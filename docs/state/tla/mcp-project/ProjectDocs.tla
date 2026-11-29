---------------------------- MODULE ProjectDocs ----------------------------
EXTENDS Naturals

VARIABLES setting, mode, disk, version, requested, observed, response, disclosed, wrote
vars == <<setting, mode, disk, version, requested, observed, response, disclosed, wrote>>
DiskStates == {"clean", "invalid", "escape", "unavailable"}
ReadTools == {"explore", "validate"}
EmptyResponse == [status |-> "none", payload |-> "none", captured |-> 0, revision |-> 0]

Init ==
    /\ setting \in {"memory", "durable", "project", "conflicting", "bad-root"}
    /\ mode = "startup"
    /\ disk = "clean"
    /\ version = 0
    /\ requested = 0
    /\ observed = [tool |-> "none", status |-> "clean", revision |-> 0]
    /\ response = EmptyResponse
    /\ disclosed = FALSE
    /\ wrote = FALSE

Start ==
    /\ mode = "startup"
    /\ mode' = CASE setting = "project" -> "project"
                 [] setting \in {"memory", "durable"} -> "bundle"
                 [] OTHER -> "refused"
    /\ UNCHANGED <<setting, disk, version, requested, observed, response, disclosed, wrote>>

Edit ==
    /\ mode = "project"
    /\ version < 2
    /\ disk' \in DiskStates
    /\ version' = version + 1
    /\ UNCHANGED <<setting, mode, requested, observed, response, disclosed, wrote>>

Location ==
    /\ mode = "project"
    /\ disclosed' = TRUE
    /\ UNCHANGED <<setting, mode, disk, version, requested, observed, response, wrote>>

Observe ==
    /\ mode = "project"
    /\ response.status # "pending"
    /\ requested' = version
    /\ \E tool \in ReadTools:
        observed' = [tool |-> tool, status |-> disk, revision |-> version]
    /\ response' = [response EXCEPT !.status = "pending"]
    /\ UNCHANGED <<setting, mode, disk, version, disclosed, wrote>>

Respond ==
    /\ response.status = "pending"
    /\ response' = [
        status |-> CASE observed.status = "clean" -> "valid"
                     [] observed.status \in {"invalid", "escape"} -> "issues"
                     [] OTHER -> "failed",
        payload |-> IF observed.status = "unavailable" THEN "none" ELSE "in-scope",
        captured |-> observed.revision,
        revision |-> requested
        ]
    /\ UNCHANGED <<setting, mode, disk, version, requested, observed, disclosed, wrote>>

OtherTools ==
    /\ mode = "project"
    /\ wrote' = wrote
    /\ UNCHANGED <<setting, mode, disk, version, requested, observed, response, disclosed>>

Next == Start \/ Edit \/ Location \/ Observe \/ Respond \/ OtherTools
Spec == Init /\ [][Next]_vars

Answered == response.status \notin {"none", "pending"}
OptInOnly == (disclosed \/ observed.tool \in ReadTools) => setting = "project"
Contained == response.payload \in {"none", "in-scope"}
InvalidIsNotValid == response.status = "valid" => observed.status = "clean"
CleanReturnsContent == Answered /\ observed.status = "clean" => response.status = "valid" /\ response.payload = "in-scope"
UnavailableFailsClosed == Answered /\ observed.status = "unavailable" => response.status = "failed" /\ response.payload = "none"
FreshAtRead == Answered => response.captured = requested /\ response.revision = requested
NoProjectWrites == ~wrote
=============================================================================
