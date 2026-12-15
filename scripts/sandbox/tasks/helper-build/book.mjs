/** Reference for book.md. */
export function runBook(events) {
  const trades = [];
  const used = new Set();
  const book = { buy: [], sell: [] }; // each in trading order
  const better = (side, a, b) => (side === "buy" ? a > b : a < b);

  const rest = (order) => {
    const queue = book[order.side];
    order.onShow = order.shown === undefined ? order.left : Math.min(order.shown, order.left);
    let at = queue.findIndex((other) => better(order.side, order.price, other.price));
    if (at === -1) at = queue.length;
    queue.splice(at, 0, order);
  };
  const crosses = (order, other) => (order.side === "buy" ? other.price <= order.price : other.price >= order.price);

  const enter = (order) => {
    const queue = book[order.side === "buy" ? "sell" : "buy"];
    if (order.tif === "fok") {
      const there = queue.filter((other) => crosses(order, other) && other.owner !== order.owner).reduce((sum, other) => sum + other.left, 0);
      if (there < order.left) return;
    }
    while (order.left > 0 && queue.length > 0 && crosses(order, queue[0])) {
      const other = queue[0];
      if (other.owner === order.owner) { queue.shift(); continue; }
      const qty = Math.min(order.left, other.onShow);
      trades.push({ buy: order.side === "buy" ? order.id : other.id, sell: order.side === "buy" ? other.id : order.id, price: other.price, qty });
      order.left -= qty;
      other.left -= qty;
      other.onShow -= qty;
      if (other.onShow === 0) {
        queue.shift();
        if (other.left > 0) rest(other);
      }
    }
    if (order.left > 0 && order.tif === "day") rest(order);
  };

  for (const event of events) {
    if (event.type === "new") {
      if (used.has(event.id) || event.qty < 1) continue;
      used.add(event.id);
      enter({ id: event.id, owner: event.owner, side: event.side, price: event.price, left: event.qty, tif: event.tif, shown: event.shown });
      continue;
    }
    const queue = [book.buy, book.sell].find((side) => side.some((order) => order.id === event.id));
    if (queue === undefined) continue;
    const at = queue.findIndex((order) => order.id === event.id);
    const order = queue[at];
    if (event.type === "cancel") { queue.splice(at, 1); continue; }
    const price = event.price ?? order.price;
    const left = event.qty ?? order.left;
    if (left < 1) { queue.splice(at, 1); continue; }
    if (price === order.price && left <= order.left) {
      order.left = left;
      order.onShow = Math.min(order.onShow, left);
      continue;
    }
    queue.splice(at, 1);
    enter({ ...order, price, left, tif: "day" });
  }
  const show = (order) => ({ id: order.id, price: order.price, shown: order.onShow, left: order.left });
  return { trades, buys: book.buy.map(show), sells: book.sell.map(show) };
}
