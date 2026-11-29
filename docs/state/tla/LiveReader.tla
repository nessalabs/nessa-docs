---- MODULE LiveReader ----
EXTENDS Naturals, FiniteSets, Sequences

Scenarios == {"routing", "serial", "manual", "stream", "project", "inventory", "pin", "arming", "timeout"}
Tabs == {"first", "second"}
Fields == {"listener", "client", "project", "grant", "request"}
Sessions == {"paired", "other-session", "browser"}
NoOwner == [epoch |-> 0, grant |-> 0]
NoFault == [rule |-> "none", input |-> 0]
NoPin == [tab |-> "none", sender |-> "none"]
NewRoute == [live |-> {}, enabled |-> {}, sent |-> FALSE, secondProject |-> 1, paired |-> "paired", pin |-> NoPin]
NewFlight == [
  phase |-> "disconnected", epoch |-> 0, grant |-> 0, grants |-> 0,
  broker |-> NoOwner, pin |-> NoOwner, closed |-> {}, pending |-> 0, issued |-> <<>>,
  inbox |-> 0, applied |-> {}, finished |-> {}, inventory |-> 1,
  enable |-> 0, posted |-> {}, approvals |-> {}, earlyInbox |-> FALSE,
  unknown |-> 0, canceled |-> {}, appliedAfterUnknown |-> FALSE
]

VARIABLES scenario, route, flight, fault
vars == <<scenario, route, flight, fault>>

Init ==
  /\ scenario \in Scenarios
  /\ IF scenario = "routing"
        THEN route \in {NewRoute, [NewRoute EXCEPT !.secondProject = 2]}
        ELSE route = NewRoute
  /\ flight = IF scenario = "routing" THEN [NewFlight EXCEPT !.phase = "inactive"] ELSE NewFlight
  /\ fault = NoFault

Audit(rule, input) == fault' = IF rule = "none" THEN NoFault ELSE [rule |-> rule, input |-> input]

Envelope(epoch, project, grant, request, element) ==
  [listener |-> epoch, client |-> epoch + 10, project |-> project,
   grant |-> grant, request |-> request, element |-> element]

Alternatives(expected, fields) == {expected} \cup {[expected EXCEPT ![field] = 99] : field \in fields}
Matches(left, right) == \A field \in Fields: left[field] = right[field]

RouteScope == /\ scenario = "routing" /\ ~route.sent /\ fault = NoFault /\ UNCHANGED scenario
FlightScope == /\ scenario # "routing" /\ fault = NoFault /\ UNCHANGED <<scenario, route>>

RouteOpen ==
  /\ RouteScope
  /\ \E tab \in Tabs \ route.live:
       route' = [route EXCEPT !.live = @ \cup {tab}]
  /\ UNCHANGED <<flight, fault>>

RouteEnable ==
  /\ RouteScope
  /\ \E tab \in route.live \ route.enabled:
       route' = [route EXCEPT !.enabled = @ \cup {tab}]
  /\ UNCHANGED <<flight, fault>>

RouteClose ==
  /\ RouteScope
  /\ \E tab \in route.live:
       route' = [route EXCEPT !.live = @ \ {tab}, !.enabled = @ \ {tab}]
  /\ UNCHANGED <<flight, fault>>

RoutePin ==
  /\ RouteScope
  /\ route.pin = NoPin
  /\ Cardinality(route.enabled) = 1
  /\ \E tab \in route.enabled:
       route' = [route EXCEPT !.pin = [tab |-> tab, sender |-> route.paired]]
  /\ UNCHANGED <<flight, fault>>

RouteReplacePair ==
  /\ RouteScope
  /\ route.pin # NoPin
  /\ route.paired = "paired"
  /\ route' = [route EXCEPT !.paired = "other-session"]
  /\ UNCHANGED <<flight, fault>>

RouteDispatch ==
  /\ RouteScope
  /\ \E tab \in Tabs, sender \in Sessions, pinned \in BOOLEAN:
       LET expected == IF tab = "first" THEN Envelope(1, 1, 1, 1, 1)
                       ELSE Envelope(2, route.secondProject, 1, 1, 1)
       IN /\ sender = route.paired
          /\ ~pinned \/ route.pin = [tab |-> tab, sender |-> sender]
          /\ tab \in route.enabled
          /\ route.enabled \ {tab} = {}
          /\ \E target \in Alternatives(expected, Fields):
               /\ target.listener = expected.listener
               /\ target.client = expected.client
               /\ target.project = expected.project
               /\ target.grant = expected.grant
               /\ target.request = expected.request
               /\ Audit(CASE sender # route.paired -> "PairedDispatch"
                          [] tab \notin route.live \/ tab \notin route.enabled -> "OptInDispatch"
                          [] Cardinality(route.enabled) # 1 -> "UniqueDispatch"
                          [] ~Matches(target, expected) -> "RoutedEnvelope"
                          [] OTHER -> "none",
                        [tab |-> tab, sender |-> sender, pinned |-> pinned, target |-> target])
  /\ route' = [route EXCEPT !.sent = TRUE]
  /\ UNCHANGED flight

Reconnect == scenario \in {"stream", "project", "arming"}
CanRearm == scenario \in {"manual", "pin"}
Project(epoch) == IF scenario = "project" THEN epoch ELSE 1
FlightEnvelope(owner, seq, element) == Envelope(owner.epoch, Project(owner.epoch), owner.grant, seq, element)
LocalOwner == [epoch |-> flight.epoch, grant |-> flight.grant]

Connect ==
  /\ FlightScope
  /\ flight.phase = "disconnected"
  /\ flight.epoch < IF Reconnect THEN 2 ELSE 1
  /\ LET epoch == flight.epoch + 1
     IN /\ flight' = [flight EXCEPT !.phase = "viewing", !.epoch = epoch, !.grants = 0, !.grant = 0, !.enable = 0]
        /\ Audit(IF epoch > flight.epoch THEN "none" ELSE "FreshConnection", epoch)

Enable ==
  /\ FlightScope
  /\ scenario # "arming"
  /\ flight.phase = "viewing"
  /\ flight.epoch \notin flight.closed
  /\ flight.broker = NoOwner
  /\ flight.grants < IF CanRearm THEN 2 ELSE 1
  /\ LET grant == flight.grants + 1
     IN /\ flight' = [flight EXCEPT !.phase = "ready", !.grant = grant, !.grants = grant,
                                    !.broker = [epoch |-> flight.epoch, grant |-> grant]]
        /\ Audit(IF grant > flight.grants THEN "none" ELSE "FreshGrant", grant)

RequestEnable ==
  /\ FlightScope
  /\ scenario = "arming"
  /\ flight.phase = "viewing"
  /\ flight.epoch \notin flight.posted \cup flight.approvals
  /\ flight' = [flight EXCEPT !.enable = flight.epoch, !.posted = @ \cup {flight.epoch}]
  /\ UNCHANGED fault

AcceptEnable ==
  /\ FlightScope
  /\ scenario = "arming"
  /\ flight.broker = NoOwner
  /\ \E epoch \in flight.posted:
       /\ epoch \notin flight.closed
       /\ flight' = [flight EXCEPT !.broker = [epoch |-> epoch, grant |-> 1],
                                    !.posted = @ \ {epoch}, !.approvals = @ \cup {epoch}]
       /\ Audit(IF epoch \in flight.closed THEN "EnableOnClosed" ELSE "none", epoch)

CurrentEnable(epoch) ==
  /\ flight.phase = "viewing"
  /\ epoch = flight.epoch
  /\ epoch = flight.enable

Activate ==
  /\ FlightScope
  /\ scenario = "arming"
  /\ \E epoch \in flight.approvals:
       /\ CurrentEnable(epoch)
       /\ flight' = [flight EXCEPT !.phase = "ready", !.grant = 1, !.grants = 1, !.enable = 0]
       /\ Audit(IF CurrentEnable(epoch) THEN "none" ELSE "ScopedActivation", epoch)

HandWhileArming ==
  /\ FlightScope
  /\ scenario = "arming"
  /\ flight.enable # 0
  /\ LET phase == "disconnected"
     IN /\ flight' = [flight EXCEPT !.phase = phase, !.enable = 0]
        /\ Audit(IF phase = "disconnected" THEN "none" ELSE "AbortEnableCloses", flight.enable)

Pin ==
  /\ FlightScope
  /\ scenario = "pin"
  /\ flight.broker # NoOwner
  /\ flight.pin # flight.broker
  /\ flight' = [flight EXCEPT !.pin = flight.broker]
  /\ UNCHANGED fault

PinnedToBroker == flight.pin = NoOwner \/ flight.pin = flight.broker

Dispatch ==
  /\ FlightScope
  /\ flight.broker # NoOwner
  /\ flight.pending = 0
  /\ PinnedToBroker
  /\ Len(flight.issued) < IF scenario \in {"inventory", "pin", "arming", "timeout"} THEN 1 ELSE 2
  /\ \E element \in (IF scenario = "inventory" THEN 0..flight.inventory ELSE {0}):
       LET previous == {i \in DOMAIN flight.issued:
                           /\ flight.issued[i].listener = flight.broker.epoch
                           /\ flight.issued[i].grant = flight.broker.grant}
           command == FlightEnvelope(flight.broker, Cardinality(previous) + 1, element)
       IN /\ flight' = [flight EXCEPT !.issued = Append(@, command), !.pending = Len(flight.issued) + 1]
          /\ Audit(CASE ~PinnedToBroker -> "PinnedGrant"
                     [] flight.pending # 0 -> "SinglePending"
                     [] (\E i \in previous: Matches(flight.issued[i], command)) -> "FreshRequest"
                     [] OTHER -> "none", command)

OwnConnection(command) ==
  /\ flight.phase # "disconnected"
  /\ command.listener = flight.epoch
  /\ command.client = flight.epoch + 10
  /\ command.project = Project(flight.epoch)

CurrentGrant(command) == flight.grant # 0 /\ command.grant = flight.grant
CurrentInventory(command) == command.element = 0 \/ command.element = flight.inventory
Seen(command) == \E i \in flight.finished: Matches(flight.issued[i], command)
BeforeActivation(command) == scenario = "arming" /\ OwnConnection(command) /\ flight.enable # 0

Deliver ==
  /\ FlightScope
  /\ flight.inbox = 0
  /\ \E i \in DOMAIN flight.issued:
       /\ ~BeforeActivation(flight.issued[i])
       /\ flight' = [flight EXCEPT !.inbox = i, !.earlyInbox = BeforeActivation(flight.issued[i])]
  /\ UNCHANGED fault

RefuseEarly ==
  /\ FlightScope
  /\ \E i \in DOMAIN flight.issued:
       /\ BeforeActivation(flight.issued[i])
       /\ flight' = [flight EXCEPT !.finished = @ \cup {i}]
  /\ UNCHANGED fault

Apply ==
  /\ FlightScope
  /\ flight.inbox # 0
  /\ LET command == flight.issued[flight.inbox]
     IN /\ OwnConnection(command)
        /\ CurrentGrant(command)
        /\ CurrentInventory(command)
        /\ ~Seen(command)
        /\ flight.inbox \notin flight.canceled
        /\ Audit(CASE ~OwnConnection(command) -> "ApplyOnOwner"
                   [] ~CurrentGrant(command) -> "ApplyWithGrant"
                   [] ~CurrentInventory(command) -> "ApplyCurrentInventory"
                   [] Seen(command) -> "ApplyOnce"
                   [] flight.inbox \in flight.canceled -> "ApplyAfterCancel"
                   [] flight.earlyInbox -> "ApplyAfterEarlyDelivery"
                   [] OTHER -> "none", command)
  /\ flight' = [flight EXCEPT !.applied = @ \cup {flight.inbox},
                              !.finished = @ \cup {flight.inbox}, !.inbox = 0, !.earlyInbox = FALSE,
                              !.appliedAfterUnknown = @ \/ flight.inbox = flight.unknown]

Drop ==
  /\ FlightScope
  /\ flight.inbox # 0
  /\ LET command == flight.issued[flight.inbox]
     IN \/ ~OwnConnection(command)
        \/ ~CurrentGrant(command)
        \/ Seen(command)
        \/ flight.inbox \in flight.canceled
  /\ flight' = [flight EXCEPT !.inbox = 0, !.earlyInbox = FALSE]
  /\ UNCHANGED fault

Reject ==
  /\ FlightScope
  /\ flight.inbox # 0
  /\ LET command == flight.issued[flight.inbox]
     IN /\ OwnConnection(command)
        /\ CurrentGrant(command)
        /\ ~CurrentInventory(command)
        /\ ~Seen(command)
  /\ flight' = [flight EXCEPT !.finished = @ \cup {flight.inbox}, !.inbox = 0, !.earlyInbox = FALSE]
  /\ UNCHANGED fault

Reply ==
  /\ FlightScope
  /\ \E slot \in DOMAIN flight.issued:
       /\ slot = flight.pending
       /\ slot \in flight.finished
       /\ LET expected == flight.issued[slot]
              replies == Alternatives(expected, Fields) \cup {flight.issued[i] : i \in DOMAIN flight.issued}
          IN \E reply \in replies:
               /\ reply.listener = expected.listener
               /\ reply.client = expected.client
               /\ reply.project = expected.project
               /\ reply.grant = expected.grant
               /\ reply.request = expected.request
               /\ Audit(CASE slot # flight.pending -> "ReplyOnlyPending"
                          [] slot \notin flight.finished -> "ReplyAfterDecision"
                          [] ~Matches(reply, expected) -> "ReplyCorrelation"
                          [] OTHER -> "none", [expected |-> expected, reply |-> reply])
  /\ flight' = [flight EXCEPT !.pending = 0]

Manual ==
  /\ FlightScope
  /\ CanRearm
  /\ flight.phase = "ready"
  /\ flight' = [flight EXCEPT !.phase = "viewing", !.grant = 0]
  /\ UNCHANGED fault

Cancel ==
  /\ FlightScope
  /\ CanRearm
  /\ flight.broker # NoOwner
  /\ \E grant \in 1..flight.grants:
       LET notice == [epoch |-> flight.epoch, grant |-> grant]
       IN /\ notice # LocalOwner
          /\ notice = flight.broker
          /\ Audit(IF notice = flight.broker THEN "none" ELSE "ScopedCancel", notice)
  /\ flight' = [flight EXCEPT !.broker = NoOwner, !.pending = 0]

ObserveDisconnect ==
  /\ FlightScope
  /\ Reconnect
  /\ flight.phase # "disconnected"
  /\ flight' = [flight EXCEPT !.phase = "disconnected", !.grant = 0, !.enable = 0]
  /\ UNCHANGED fault

BrokerClose ==
  /\ FlightScope
  /\ Reconnect
  /\ \E epoch \in 1..flight.epoch:
       LET ownsWork == flight.broker.epoch = epoch
           dropWork == ownsWork
       IN /\ flight' = [flight EXCEPT !.closed = @ \cup {epoch},
                                     !.broker = IF dropWork THEN NoOwner ELSE @,
                                     !.pending = IF dropWork THEN 0 ELSE @]
          /\ Audit(IF dropWork /\ ~ownsWork /\ flight.broker # NoOwner
                     THEN "ScopedClose" ELSE "none", epoch)

ReplaceInventory ==
  /\ FlightScope
  /\ scenario = "inventory"
  /\ flight.inventory = 1
  /\ LET element == 2
     IN /\ flight' = [flight EXCEPT !.inventory = element]
        /\ Audit(IF element # flight.inventory THEN "none" ELSE "FreshElement", element)

Timeout ==
  /\ FlightScope
  /\ scenario = "timeout"
  /\ flight.pending # 0
  /\ flight' = [flight EXCEPT !.unknown = flight.pending, !.pending = 0]
  /\ UNCHANGED fault

ObserveCancel ==
  /\ FlightScope
  /\ scenario = "timeout"
  /\ flight.unknown # 0
  /\ flight' = [flight EXCEPT !.canceled = @ \cup {flight.unknown}]
  /\ UNCHANGED fault

Next ==
  \/ RouteOpen \/ RouteEnable \/ RouteClose \/ RoutePin \/ RouteReplacePair \/ RouteDispatch
  \/ Connect \/ Enable \/ RequestEnable \/ AcceptEnable \/ Activate \/ HandWhileArming
  \/ Pin \/ Dispatch \/ Deliver \/ RefuseEarly \/ Apply \/ Drop \/ Reject \/ Reply
  \/ Manual \/ Cancel \/ ObserveDisconnect \/ BrokerClose \/ ReplaceInventory
  \/ Timeout \/ ObserveCancel

Spec == Init /\ [][Next]_vars

PairedDispatch == fault.rule # "PairedDispatch"
OptInDispatch == fault.rule # "OptInDispatch"
UniqueDispatch == fault.rule # "UniqueDispatch"
RoutedEnvelope == fault.rule # "RoutedEnvelope"
ApplyOnOwner == fault.rule # "ApplyOnOwner"
ApplyWithGrant == fault.rule # "ApplyWithGrant"
ApplyCurrentInventory == fault.rule # "ApplyCurrentInventory"
ApplyOnce == fault.rule # "ApplyOnce"
ReplyAfterDecision == fault.rule # "ReplyAfterDecision"
ReplyOnlyPending == fault.rule # "ReplyOnlyPending"
ReplyCorrelation == fault.rule # "ReplyCorrelation"
ScopedCancel == fault.rule # "ScopedCancel"
ScopedClose == fault.rule # "ScopedClose"
FreshConnection == fault.rule # "FreshConnection"
FreshGrant == fault.rule # "FreshGrant"
PinnedGrant == fault.rule # "PinnedGrant"
FreshRequest == fault.rule # "FreshRequest"
SinglePending == fault.rule # "SinglePending"
EnableOnClosed == fault.rule # "EnableOnClosed"
ScopedActivation == fault.rule # "ScopedActivation"
AbortEnableCloses == fault.rule # "AbortEnableCloses"
ApplyAfterEarlyDelivery == fault.rule # "ApplyAfterEarlyDelivery"
ApplyAfterCancel == fault.rule # "ApplyAfterCancel"
FreshElement == fault.rule # "FreshElement"
ClosedWithoutGrant == flight.phase # "ready" => flight.grant = 0
ReadyWithGrant == flight.phase = "ready" => flight.grant \in 1..flight.grants
BrokerOwnerLive == flight.broker.epoch \notin flight.closed
PendingHasOwner ==
  flight.pending # 0 =>
    /\ flight.pending \in DOMAIN flight.issued
    /\ flight.issued[flight.pending].listener = flight.broker.epoch
    /\ flight.issued[flight.pending].grant = flight.broker.grant
TypeOK ==
  /\ scenario \in Scenarios
  /\ route.enabled \subseteq route.live
  /\ route.live \subseteq Tabs
  /\ route.sent \in BOOLEAN
  /\ route.secondProject \in 1..2
  /\ route.paired \in Sessions \ {"browser"}
  /\ flight.phase \in IF scenario = "routing" THEN {"inactive"} ELSE {"disconnected", "viewing", "ready"}
  /\ flight.epoch \in 0..2
  /\ flight.grants \in 0..2
  /\ flight.grant \in 0..flight.grants
  /\ flight.closed \subseteq 1..flight.epoch
  /\ flight.broker \in [epoch: 0..flight.epoch, grant: 0..2]
  /\ flight.pin \in [epoch: 0..flight.epoch, grant: 0..2]
  /\ flight.pending \in {0} \cup DOMAIN flight.issued
  /\ flight.inbox \in {0} \cup DOMAIN flight.issued
  /\ flight.applied \subseteq flight.finished
  /\ flight.finished \subseteq DOMAIN flight.issued
  /\ Len(flight.issued) <= 2
  /\ flight.inventory \in 1..2
  /\ flight.enable \in 0..flight.epoch
  /\ flight.posted \subseteq 1..flight.epoch
  /\ flight.approvals \subseteq 1..flight.epoch
  /\ flight.earlyInbox \in BOOLEAN
  /\ flight.unknown \in {0} \cup DOMAIN flight.issued
  /\ flight.canceled \subseteq DOMAIN flight.issued
  /\ flight.appliedAfterUnknown \in BOOLEAN
====
