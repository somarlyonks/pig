------------------------------ MODULE JobChain ------------------------------
(***************************************************************************)
(* Formal model of PiG's per-lane durable job scheduling, bounded review   *)
(* concurrency pool, and anchor-scoped cancellation                        *)
(* (src/durable/schedule.ts + admission.ts + job-task.ts + inspect.ts).    *)
(*                                                                         *)
(* Key invariants:                                                         *)
(* 1. Work jobs stay serialized on the repository work lane.               *)
(* 2. Review jobs serialize per PR lane and run concurrently across PRs    *)
(*    up to MaxConcurrentReviews via durable `policy: "any"` slot waits.   *)
(* 3. Control jobs bypass all lanes/pools, and anchor-scoped cancel only   *)
(*    aborts live jobs matching that issue/PR anchor.                      *)
(* 4. Terminal (completed/aborted) predecessors unblock lane successors    *)
(*    and immediately release their concurrency slot.                      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    WorkJobs,               \* e.g. {1, 2}
    ReviewJobs,             \* e.g. {3, 4, 5}
    ControlJobs,            \* e.g. {6}
    MaxConcurrentReviews    \* e.g. 2 (default 5 in runtime)

AllCodingJobs == WorkJobs \cup ReviewJobs
AllJobs == AllCodingJobs \cup ControlJobs

\* Deterministic anchor mapping:
\*   work jobs -> anchor 10; review jobs -> PR 20 (two jobs) and PR 21 (one job)
\*   so the model exercises both same-PR serialization and cross-PR concurrency.
AnchorOf(j) ==
    IF j \in WorkJobs THEN 10
    ELSE IF j = 3 \/ j = 4 THEN 20
    ELSE IF j = 5 THEN 21
    ELSE 20

LaneOf(j) ==
    IF j \in WorkJobs THEN <<"work", 0>>
    ELSE <<"review", AnchorOf(j)>>

Lanes == {LaneOf(j) : j \in AllCodingJobs}

VARIABLES
    \* State per job: "unadmitted", "waiting_lane", "waiting_slot", "running", "completed", "aborted"
    state,
    \* Lane predecessor ("none" or a coding job ID)
    pred,
    \* Tail per lane ("none" or last admitted coding job ID on that lane)
    laneTail,
    \* Active review concurrency slot holders
    activeReviews,
    \* Abort flag per job
    abortRequested

vars == <<state, pred, laneTail, activeReviews, abortRequested>>

IsTerminal(j) == state[j] \in {"completed", "aborted"}

Init ==
    /\ state = [j \in AllJobs |-> "unadmitted"]
    /\ pred = [j \in AllJobs |-> "none"]
    /\ laneTail = [l \in Lanes |-> "none"]
    /\ activeReviews = {}
    /\ abortRequested = [j \in AllJobs |-> FALSE]

\* Atomic admission of a work job: links to the repository work lane tail.
AdmitWork(j) ==
    /\ j \in WorkJobs
    /\ state[j] = "unadmitted"
    /\ LET l == LaneOf(j)
           p == laneTail[l]
       IN /\ pred' = [pred EXCEPT ![j] = p]
          /\ laneTail' = [laneTail EXCEPT ![l] = j]
          /\ state' = [state EXCEPT ![j] =
                IF p = "none" \/ IsTerminal(p) THEN "running" ELSE "waiting_lane"]
    /\ UNCHANGED <<activeReviews, abortRequested>>

\* Atomic admission of a review job: links to its per-PR lane tail.
AdmitReview(j) ==
    /\ j \in ReviewJobs
    /\ state[j] = "unadmitted"
    /\ LET l == LaneOf(j)
           p == laneTail[l]
       IN /\ pred' = [pred EXCEPT ![j] = p]
          /\ laneTail' = [laneTail EXCEPT ![l] = j]
          /\ IF p # "none" /\ ~IsTerminal(p)
             THEN /\ state' = [state EXCEPT ![j] = "waiting_lane"]
                  /\ UNCHANGED activeReviews
             ELSE IF Cardinality(activeReviews) < MaxConcurrentReviews
                  THEN /\ state' = [state EXCEPT ![j] = "running"]
                       /\ activeReviews' = activeReviews \cup {j}
                  ELSE /\ state' = [state EXCEPT ![j] = "waiting_slot"]
                       /\ UNCHANGED activeReviews
    /\ UNCHANGED abortRequested

\* Atomic admission of a control job: bypasses all lanes and pools.
AdmitControl(c) ==
    /\ c \in ControlJobs
    /\ state[c] = "unadmitted"
    /\ state' = [state EXCEPT ![c] = "running"]
    /\ UNCHANGED <<pred, laneTail, activeReviews, abortRequested>>

\* A lane-waiting work job starts once its lane predecessor reaches terminal.
StartWaitingWork(j) ==
    /\ j \in WorkJobs
    /\ state[j] = "waiting_lane"
    /\ ~abortRequested[j]
    /\ pred[j] # "none"
    /\ IsTerminal(pred[j])
    /\ state' = [state EXCEPT ![j] = "running"]
    /\ UNCHANGED <<pred, laneTail, activeReviews, abortRequested>>

\* A lane-waiting review job enters running if a slot is free, else waits on active slots.
AdvanceWaitingReviewLane(j) ==
    /\ j \in ReviewJobs
    /\ state[j] = "waiting_lane"
    /\ ~abortRequested[j]
    /\ pred[j] # "none"
    /\ IsTerminal(pred[j])
    /\ IF Cardinality(activeReviews) < MaxConcurrentReviews
       THEN /\ state' = [state EXCEPT ![j] = "running"]
            /\ activeReviews' = activeReviews \cup {j}
       ELSE /\ state' = [state EXCEPT ![j] = "waiting_slot"]
            /\ UNCHANGED activeReviews
    /\ UNCHANGED <<pred, laneTail, abortRequested>>

\* A slot-waiting review job acquires a slot once any active review finishes (`policy: "any"`).
AcquireReviewSlot(j) ==
    /\ j \in ReviewJobs
    /\ state[j] = "waiting_slot"
    /\ ~abortRequested[j]
    /\ Cardinality(activeReviews) < MaxConcurrentReviews
    /\ state' = [state EXCEPT ![j] = "running"]
    /\ activeReviews' = activeReviews \cup {j}
    /\ UNCHANGED <<pred, laneTail, abortRequested>>

\* A running coding job finishes normally and releases any held slot.
CompleteCoding(j) ==
    /\ j \in AllCodingJobs
    /\ state[j] = "running"
    /\ ~abortRequested[j]
    /\ state' = [state EXCEPT ![j] = "completed"]
    /\ activeReviews' = activeReviews \ {j}
    /\ UNCHANGED <<pred, laneTail, abortRequested>>

\* An anchor-scoped cancel marks only live jobs on AnchorOf(c) as abortRequested.
RunScopedCancel(c) ==
    /\ c \in ControlJobs
    /\ state[c] = "running"
    /\ abortRequested' = [j \in AllJobs |->
            IF j \in AllCodingJobs
               /\ AnchorOf(j) = AnchorOf(c)
               /\ state[j] \in {"waiting_lane", "waiting_slot", "running"}
            THEN TRUE
            ELSE abortRequested[j]]
    /\ state' = [state EXCEPT ![c] = "completed"]
    /\ UNCHANGED <<pred, laneTail, activeReviews>>

\* Any abort-marked coding job runs its abort handler, terminates, and releases its slot.
AbortJob(j) ==
    /\ j \in AllCodingJobs
    /\ state[j] \in {"waiting_lane", "waiting_slot", "running"}
    /\ abortRequested[j]
    /\ state' = [state EXCEPT ![j] = "aborted"]
    /\ activeReviews' = activeReviews \ {j}
    /\ UNCHANGED <<pred, laneTail, abortRequested>>

Next ==
    \/ \E j \in WorkJobs : AdmitWork(j) \/ StartWaitingWork(j)
    \/ \E j \in ReviewJobs : AdmitReview(j) \/ AdvanceWaitingReviewLane(j) \/ AcquireReviewSlot(j)
    \/ \E j \in AllCodingJobs : CompleteCoding(j) \/ AbortJob(j)
    \/ \E c \in ControlJobs : AdmitControl(c) \/ RunScopedCancel(c)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ \A j \in AllJobs : state[j] \in {"unadmitted", "waiting_lane", "waiting_slot", "running", "completed", "aborted"}
    /\ \A j \in AllJobs : pred[j] = "none" \/ pred[j] \in AllCodingJobs
    /\ \A l \in Lanes : laneTail[l] = "none" \/ laneTail[l] \in AllCodingJobs
    /\ activeReviews \subseteq ReviewJobs
    /\ \A j \in AllJobs : abortRequested[j] \in BOOLEAN

\* Safety 1: Work jobs stay serialized per repository.
AtMostOneRunningWorkJob ==
    \A a, b \in WorkJobs : (state[a] = "running" /\ state[b] = "running") => a = b

\* Safety 2: Running reviews never exceed MaxConcurrentReviews.
AtMostMaxConcurrentReviews ==
    Cardinality({j \in ReviewJobs : state[j] = "running"}) <= MaxConcurrentReviews

\* Safety 3: Active slot set matches running review jobs exactly (no leaked slots).
ActiveSlotsMatchRunningReviews ==
    activeReviews = {j \in ReviewJobs : state[j] = "running"}

\* Safety 4: No coding job runs while its lane predecessor is non-terminal.
LaneOrderRespected ==
    \A j \in AllCodingJobs : (state[j] = "running" /\ pred[j] # "none") => IsTerminal(pred[j])

\* Safety 5: Control jobs never depend on any lane.
ControlNeverChained ==
    \A c \in ControlJobs : pred[c] = "none"

\* Safety 6: Anchor-scoped cancel never aborts a job on another anchor.
ScopedCancelOnlyTargetsMatchingAnchor ==
    \A j \in AllCodingJobs :
        abortRequested[j] => \E c \in ControlJobs : AnchorOf(j) = AnchorOf(c)

=============================================================================
