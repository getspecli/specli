# Order Service – Design

Overview of the **order service**. See the [API](api/openapi.yaml) and the [sequence diagram](sequence.puml).

## Sequence (embedded file)

![Order flow](sequence.puml)

## Inline diagram

```plantuml
@startuml
Alice -> Bob: Hello
Bob --> Alice: Hi
@enduml
```

## ArchiMate

ArchiMate works through PlantUML's stdlib (`!include <archimate/Archimate>`), embedded from [archimate.puml](archimate.puml). Click any diagram to zoom into it.

![Order handling layers](archimate.puml)

## Flow (Mermaid)

ok this is cool

```mermaid
flowchart LR
  Cart --> Checkout --> Payment
```

## More formats

- Process: [process.bpmn](process.bpmn) (BPMN) and [discount.dmn](discount.dmn) (DMN decision table)
- Whiteboards (read-only viewers): [architecture.drawio](architecture.drawio) (draw.io, two pages) and [sketch.excalidraw](sketch.excalidraw) (Excalidraw); [compressed.drawio](compressed.drawio) uses draw.io's compressed storage

Embedded like images:

![Architecture](architecture.drawio)

![Sketch](sketch.excalidraw)
- Behaviour: [checkout.feature](checkout.feature) (Gherkin)
- Data contract: [user.schema.json](user.schema.json) (JSON Schema)

Graphviz DOT works inline and as an embedded file ([graph.dot](graph.dot)):

```dot
digraph { Cart -> Checkout -> Payment }
```

![Services](graph.dot)

See also [the full flow](flow.mmd), the [class model](classes.puml) and the [order events](asyncapi.yaml).

## Decisions and other cool things

| # | Decision | Status |
|---|----------|--------|
| 1 | Orders are immutable after payment | accepted |

## More Mermaid types

```mermaid
sequenceDiagram
  Alice->>Bob: Hi
  Bob-->>Alice: Hello
```

```mermaid
classDiagram
  class Order { +id +total() }
  Order --> Customer
```

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Paid
```
