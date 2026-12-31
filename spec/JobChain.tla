------------------------------ MODULE JobChain ------------------------------
(***************************************************************************)
(* Formal model of PiG's per-lane durable job scheduling, bounded review   *)
(* concurrency pool, same-PR work/review serialization, and anchor-scoped  *)
(* cancellation                                                            *)
(* (src/durable/schedule.ts + admission.ts + job-task.ts + inspect.ts).    *)
(*                                                                         *)
(* Key invariants:                                                         *)
(* 1. Work jobs stay serialized on the repository work lane.               *)
(* 2. PR-anchored work also attaches to that PR's review lane, so work and *)
(*    review on the same PR stay serialized without blocking other PRs.    *)
(* 3. Review jobs serialize per PR lane and run concurrently across PRs    *)
(*    up to MaxConcurrentReviews via durable `policy: "any"` slot waits.   *)
(* 4. Control jobs bypass all lanes/pools, and anchor-scoped cancel only   *)
(*    aborts live jobs matching that issue/PR anchor.                      *)
(* 5. Terminal (completed/aborted) predecessors unblock lane successors    *)
(*    and immediately release their concurrency slot.                      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    WorkJobs,               \* e.g. {1, 2}  (1 on issue 10, 2 on PR 20)
    ReviewJobs,             \* e.g. {3, 4, 5} (3 & 4 on PR 20, 5 on PR 21)
    ControlJobs,            \* e.g. {6} (cancel on PR 20)
    MaxConcurrentReviews    \* e.g. 2 (default 5 in runtime)

AllCodingJobs == WorkJobs \cup ReviewJobs
AllJobs == AllCodingJobs \cup ControlJobs

\* Deterministic anchor mapping:
\*   work job 1 -> issue 10; work job 2 -> PR 20 (shares PR 20 with reviews 3 & 4);
\*   review jobs 3, 4 -> PR 20; review job 5 -> PR 21; cancel job 6 -> PR 20.
AnchorOf(j) ==
    IF j = 1 THEN 10
    ELSE IF j \in {2, 3, 4, 6} THEN 20
    ELSE 21

LanesOf(j) ==
    IF j = 1 THEN {<<"work", 0>>}
    ELSE IF j = 2 THEN {<<"work", 0>>, <<"review", 20>>}
    ELSE IF j \in ReviewJobs THEN {<<"review", AnchorOf(j)>>}
    ELSE {}

Lanes == UNION {LanesOf(j) : j \in AllCodingJobs}

VARIABLES
    \* State per job: "unadmitted", "waiting_lane", "waiting_slot", "running", "completed", "aborted"
    state,
    \* Set of lane predecessors per job (empty for unadmitted/control/no-pred jobs)
    preds,
    \* Tail per lane ("none" or last admitted coding job ID on that lane)
    laneTail,
    \* Active review concurrency slot holders
    activeReviews,
    \* Abort flag per job
    abortRequested

vars == <<state, preds, laneTail, activeReviews, abortRequested>>

IsTerminal(j) == state[j] \in {"completed", "aborted"}

LivePredsOf(j) ==
    {laneTail[l] : l \in LanesOf(j)} \ {"none"}

Init ==
    /\ state = [j \in AllJobs |-> "unadmitted"]
    /\ preds = [j \in AllJobs |-> {}]
    /\ laneTail = [l \in Lanes |-> "none"]
    /\ activeReviews = {}
    /\ abortRequested = [j \in AllJobs |-> FALSE]

\* Atomic admission of a work job: links to its work lane (and PR review lane if PR-anchored).
AdmitWork(j) ==
    /\ j \in WorkJobs
    /\ state[j] = "unadmitted"
    /\ LET ps == LivePredsOf(j)
           hasLive == \E p \in ps : ~IsTerminal(p)
       IN /\ preds' = [preds EXCEPT ![j] = ps]
          /\ laneTail' = [l \in Lanes |-> IF l \in LanesOf(j) THEN j ELSE laneTail[l]]
          /\ state' = [state EXCEPT ![j] = IF hasLive THEN "waiting_lane" ELSE "running"]
    /\ UNCHANGED <<activeReviews, abortRequested>>

\* Atomic admission of a review job: links to its per-PR lane tail.
AdmitReview(j) ==
    /\ j \in ReviewJobs
    /\ state[j] = "unadmitted"
    /\ LET ps == LivePredsOf(j)
           hasLive == \E p \in ps : ~IsTerminal(p)
       IN /\ preds' = [preds EXCEPT ![j] = ps]
          /\ laneTail' = [l \in Lanes |-> IF l \in LanesOf(j) THEN j ELSE laneTail[l]]
          /\ IF hasLive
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
    /\ UNCHANGED <<preds, laneTail, activeReviews, abortRequested>>

\* A lane-waiting work job starts once all of its lane predecessors reach terminal (allSettled).
StartWaitingWork(j) ==
    /\ j \in WorkJobs
    /\ state[j] = "waiting_lane"
    /\ ~abortRequested[j]
    /\ \A p \in preds[j] : IsTerminal(p)
    /\ state' = [state EXCEPT ![j] = "running"]
    /\ UNCHANGED <<preds, laneTail, activeReviews, abortRequested>>

\* A lane-waiting review job enters running if a slot is free, else waits on active slots.
AdvanceWaitingReviewLane(j) ==
    /\ j \in ReviewJobs
    /\ state[j] = "waiting_lane"
    /\ ~abortRequested[j]
    /\ \A p \in preds[j] : IsTerminal(p)
    /\ IF Cardinality(activeReviews) < MaxConcurrentReviews
       THEN /\ state' = [state EXCEPT ![j] = "running"]
            /\ activeReviews' = activeReviews \cup {j}
       ELSE /\ state' = [state EXCEPT ![j] = "waiting_slot"]
            /\ UNCHANGED activeReviews
    /\ UNCHANGED <<preds, laneTail, abortRequested>>

\* A slot-waiting review job acquires a slot once any active review finishes (`policy: "any"`).
AcquireReviewSlot(j) ==
    /\ j \in ReviewJobs
    /\ state[j] = "waiting_slot"
    /\ ~abortRequested[j]
    /\ Cardinality(activeReviews) < MaxConcurrentReviews
    /\ state' = [state EXCEPT ![j] = "running"]
    /\ activeReviews' = activeReviews \cup {j}
    /\ UNCHANGED <<preds, laneTail, abortRequested>>

\* A running coding job finishes normally and releases any held slot.
CompleteCoding(j) ==
    /\ j \in AllCodingJobs
    /\ state[j] = "running"
    /\ ~abortRequested[j]
    /\ state' = [state EXCEPT ![j] = "completed"]
    /\ activeReviews' = activeReviews \ {j}
    /\ UNCHANGED <<preds, laneTail, abortRequested>>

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
    /\ UNCHANGED <<preds, laneTail, activeReviews>>

\* Any abort-marked coding job runs its abort handler, terminates, and releases its slot.
AbortJob(j) ==
    /\ j \in AllCodingJobs
    /\ state[j] \in {"waiting_lane", "waiting_slot", "running"}
    /\ abortRequested[j]
    /\ state' = [state EXCEPT ![j] = "aborted"]
    /\ activeReviews' = activeReviews \ {j}
    /\ UNCHANGED <<preds, laneTail, abortRequested>>

Next ==
    \/ \E j \in WorkJobs : AdmitWork(j) \/ StartWaitingWork(j)
    \/ \E j \in ReviewJobs : AdmitReview(j) \/ AdvanceWaitingReviewLane(j) \/ AcquireReviewSlot(j)
    \/ \E j \in AllCodingJobs : CompleteCoding(j) \/ AbortJob(j)
    \/ \E c \in ControlJobs : AdmitControl(c) \/ RunScopedCancel(c)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ \A j \in AllJobs : state[j] \in {"unadmitted", "waiting_lane", "waiting_slot", "running", "completed", "aborted"}
    /\ \A j \in AllJobs : preds[j] \subseteq AllCodingJobs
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

\* Safety 4: No coding job runs while any of its lane predecessors is non-terminal.
LaneOrderRespected ==
    \A j \in AllCodingJobs : (state[j] = "running") => (\A p \in preds[j] : IsTerminal(p))

\* Safety 5: Jobs sharing a lane (including work and review on the same PR) never run concurrently.
SameLaneMutuallyExclusive ==
    \A a, b \in AllCodingJobs :
        (state[a] = "running" /\ state[b] = "running" /\ (LanesOf(a) \cap LanesOf(b) # {})) => a = b

\* Safety 6: Control jobs never depend on any lane.
ControlNeverChained ==
    \A c \in ControlJobs : preds[c] = {}

\* Safety 7: Anchor-scoped cancel never aborts a job on another anchor.
ScopedCancelOnlyTargetsMatchingAnchor ==
    \A j \in AllCodingJobs :
        abortRequested[j] => \E c \in ControlJobs : AnchorOf(j) = AnchorOf(c)

=============================================================================
