------------------------------ MODULE JobChain ------------------------------
(***************************************************************************)
(* Formal model of PiG's per-repository serial coding job chain and        *)
(* chain-bypassing control jobs (src/durable/admission.ts + job-task.ts).  *)
(*                                                                         *)
(* Key invariants:                                                         *)
(* 1. At most one coding job executes concurrently for a repository.       *)
(* 2. Control jobs (cancel/help) bypass the chain and can finish while a   *)
(*    coding job is running.                                               *)
(* 3. Aborting or failing a predecessor unblocks its successor in the      *)
(*    repository chain (allSettled semantics).                             *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    CodingJobs,   \* e.g. {1, 2}
    ControlJobs   \* e.g. {3}

AllJobs == CodingJobs \cup ControlJobs

VARIABLES
    \* State per job: "unadmitted", "waiting", "running", "completed", "aborted"
    state,
    \* Predecessor in the repo chain ("none" or a coding job ID)
    pred,
    \* Tail of the repo chain ("none" or last admitted coding job ID)
    repoTail,
    \* Abort flag per job
    abortRequested

vars == <<state, pred, repoTail, abortRequested>>

IsTerminal(j) == state[j] \in {"completed", "aborted"}

Init ==
    /\ state = [j \in AllJobs |-> "unadmitted"]
    /\ pred = [j \in AllJobs |-> "none"]
    /\ repoTail = "none"
    /\ abortRequested = [j \in AllJobs |-> FALSE]

\* Atomic admission of a coding job: links to repoTail and becomes new tail.
AdmitCoding(j) ==
    /\ j \in CodingJobs
    /\ state[j] = "unadmitted"
    /\ pred' = [pred EXCEPT ![j] = repoTail]
    /\ repoTail' = j
    /\ state' = [state EXCEPT ![j] = IF repoTail = "none" THEN "running" ELSE "waiting"]
    /\ UNCHANGED abortRequested

\* Atomic admission of a control job: bypasses the chain immediately.
AdmitControl(j) ==
    /\ j \in ControlJobs
    /\ state[j] = "unadmitted"
    /\ state' = [state EXCEPT ![j] = "running"]
    /\ UNCHANGED <<pred, repoTail, abortRequested>>

\* A waiting coding job starts once its predecessor reaches any terminal state (allSettled).
StartWaiting(j) ==
    /\ j \in CodingJobs
    /\ state[j] = "waiting"
    /\ ~abortRequested[j]
    /\ pred[j] # "none"
    /\ IsTerminal(pred[j])
    /\ state' = [state EXCEPT ![j] = "running"]
    /\ UNCHANGED <<pred, repoTail, abortRequested>>

\* A coding job finishes normally.
CompleteCoding(j) ==
    /\ j \in CodingJobs
    /\ state[j] = "running"
    /\ ~abortRequested[j]
    /\ state' = [state EXCEPT ![j] = "completed"]
    /\ UNCHANGED <<pred, repoTail, abortRequested>>

\* A control (cancel) job marks all live coding jobs as abortRequested and completes immediately.
RunCancel(c) ==
    /\ c \in ControlJobs
    /\ state[c] = "running"
    /\ abortRequested' = [j \in AllJobs |->
            IF j \in CodingJobs /\ state[j] \in {"waiting", "running"}
            THEN TRUE
            ELSE abortRequested[j]]
    /\ state' = [state EXCEPT ![c] = "completed"]
    /\ UNCHANGED <<pred, repoTail>>

\* Any abort-marked coding job runs its abort handler and terminates.
AbortJob(j) ==
    /\ j \in CodingJobs
    /\ state[j] \in {"waiting", "running"}
    /\ abortRequested[j]
    /\ state' = [state EXCEPT ![j] = "aborted"]
    /\ UNCHANGED <<pred, repoTail, abortRequested>>

Next ==
    \/ \E j \in CodingJobs : AdmitCoding(j) \/ StartWaiting(j) \/ CompleteCoding(j) \/ AbortJob(j)
    \/ \E c \in ControlJobs : AdmitControl(c) \/ RunCancel(c)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ \A j \in AllJobs : state[j] \in {"unadmitted", "waiting", "running", "completed", "aborted"}
    /\ \A j \in AllJobs : pred[j] = "none" \/ pred[j] \in CodingJobs
    /\ (repoTail = "none" \/ repoTail \in CodingJobs)
    /\ \A j \in AllJobs : abortRequested[j] \in BOOLEAN

\* Safety 1: Per-repository serialization — at most one coding job runs at once.
AtMostOneRunningCodingJob ==
    \A a, b \in CodingJobs : (state[a] = "running" /\ state[b] = "running") => a = b

\* Safety 2: A coding job never runs while its predecessor is non-terminal.
ChainOrderRespected ==
    \A j \in CodingJobs : (state[j] = "running" /\ pred[j] # "none") => IsTerminal(pred[j])

\* Safety 3: Control jobs never depend on the repo chain.
ControlNeverChained ==
    \A c \in ControlJobs : pred[c] = "none"

=============================================================================
