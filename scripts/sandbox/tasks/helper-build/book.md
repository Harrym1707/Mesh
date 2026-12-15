# Order book

`runBook(events)` plays a list of events, in order, through an empty order book and returns `{ trades, buys, sells }`.

Events:

- `{ type: "new", id, owner, side, price, qty, tif, shown }`: `side` is `"buy"` or `"sell"`; `tif` is `"day"`, `"ioc"` or
  `"fok"`; `shown` is optional. Prices and quantities are whole numbers.
- `{ type: "cancel", id }`
- `{ type: "amend", id, price, qty }`: `price` and `qty` are each optional.

Rules:

1. An incoming order trades with resting orders on the other side whose price is as good as its own or better: the best
   price first and, at one price, the order that has been in its place longest. Each trade is
   `{ buy, sell, price, qty }` with the two order ids and the resting order's price, and is added to `trades`.
2. What is left of a `day` order rests in the book. What is left of an `ioc` order is dropped. A `fok` order trades in
   full at once or does nothing at all.
3. An order with `shown` rests with at most that many on show and the rest hidden. One trade takes at most what is on
   show. When what is on show has all been traded and some is hidden, the order shows again up to `shown` and goes to the
   back of the queue at its price; the incoming order may reach it again. An order trades with its whole quantity while
   it is incoming: `shown` matters only once it rests.
4. Two orders of the same owner never trade. When an incoming order reaches a resting order of its own owner, the resting
   order is cancelled, hidden part included, and the incoming order goes on to the next.
5. Whether a `fok` order can trade in full counts hidden quantity and leaves out its owner's own orders. A `fok` order
   that does nothing cancels nothing either.
6. A `cancel` takes a resting order out of the book.
7. An `amend` sets a resting order's price, its whole remaining quantity (hidden part included), or both. If the price
   stays the same and the quantity does not go up, the order keeps its place, and what it has on show is cut only if it is
   now more than the remaining quantity. Otherwise the order leaves its place and comes in again as a new `day` order
   with the same id, owner, side and `shown`, and can trade. A quantity below 1 cancels the order.
8. A `new` with an id that an earlier order has used is ignored, whatever became of that order. A `new` with a quantity
   below 1 is ignored and does not use up its id. A `cancel` or `amend` for an order that is not resting is ignored.

`buys` and `sells` are the resting orders at the end, in the order in which they would trade, each as
`{ id, price, shown, left }`: `shown` is what is on show now and `left` is the whole remaining quantity.
