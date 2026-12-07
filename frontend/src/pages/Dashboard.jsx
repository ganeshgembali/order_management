import { BarChart, StatusChart } from "../components/Charts.jsx";
import { EmptyState, ErrorState, Spinner, StatusBadge, formatDate, formatDateTime, formatMoney, useLoad } from "../components/ui.jsx";

function Metric({ label, value, alert, accent }) {
  return (
    <article className={`card metric ${alert ? "alert" : ""} ${accent ? "accent" : ""}`}>
      <span>{label}</span>
      <strong>{value}</strong>
    </article>
  );
}

export default function Dashboard({ api, refreshKey, openCustomer, go }) {
  const { data, loading, error, reload } = useLoad(() => api("/api/admin/dashboard"), [refreshKey]);
  if (loading && !data) return <Spinner />;
  if (error) return <ErrorState message={error} onRetry={reload} />;

  return (
    <>
      <div className="metrics">
        <Metric label="Total orders" value={data.totalOrders} />
        <Metric label="Pending approvals" value={data.pendingApprovals} />
        <Metric label="Approved orders" value={data.approvedOrders} />
        <Metric label="Held orders" value={data.heldOrders} />
        <Metric label="Stock review" value={data.needsClarificationOrders ?? 0} />
        <Metric label="Customers" value={data.totalCustomers} />
        <Metric label="Approved sales" value={formatMoney(data.approvedRevenue)} accent />
        <Metric label="Receivables outstanding" value={formatMoney(data.totalReceivables)} />
        <Metric label="Overdue" value={formatMoney(data.overdueAmount)} alert={data.overdueAmount > 0} />
        <Metric label="Low-stock products" value={data.lowStockProducts.length} alert={data.lowStockProducts.length > 0} />
        <Metric label="Media needing review" value={data.mediaNeedsReview ?? 0} alert={data.mediaNeedsReview > 0} />
      </div>

      <div className="grid-2">
        <section className="card">
          <div className="card-head"><h2>Approved sales, last 14 days</h2><button className="btn btn-sm" onClick={() => go("reports")}>Reports</button></div>
          <div className="card-body">
            {(data.salesSeries || []).some((row) => row.amount > 0)
              ? <BarChart data={data.salesSeries} />
              : <EmptyState title="No approved sales in the last 14 days" />}
          </div>
        </section>
        <section className="card">
          <div className="card-head"><h2>Orders by status</h2></div>
          <div className="card-body"><StatusChart data={data.statusCounts || []} /></div>
        </section>
      </div>

      <div className="grid-2">
        <section className="card">
          <div className="card-head"><h2>Recent orders</h2><button className="btn btn-sm" onClick={() => go("orders")}>All orders</button></div>
          {data.recentOrders.length === 0 ? <EmptyState title="No orders yet">Orders from WhatsApp appear here.</EmptyState> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Order</th><th>Customer</th><th className="num">Total</th><th>Status</th></tr></thead>
                <tbody>
                  {data.recentOrders.map((order) => (
                    <tr key={order._id}>
                      <td>{order.orderNumber}<div className="muted small">{formatDate(order.createdAt)}</div></td>
                      <td>
                        {order.customerId ? <button className="link" onClick={() => openCustomer(order.customerId._id)}>{order.customerId.name || order.customerId.whatsappPhone}</button> : "-"}
                      </td>
                      <td className="num">{formatMoney(order.totalAmount)}</td>
                      <td><StatusBadge status={order.status} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="card">
          <div className="card-head"><h2>Low stock</h2><button className="btn btn-sm" onClick={() => go("products")}>Products</button></div>
          {data.lowStockProducts.length === 0 ? <EmptyState title="Stock levels are healthy" /> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Product</th><th className="num">Stock</th><th className="num">Reorder at</th></tr></thead>
                <tbody>
                  {data.lowStockProducts.map((product) => (
                    <tr key={product._id}>
                      <td>{product.name}</td>
                      <td className="num danger-text">{product.stock} {product.unit}</td>
                      <td className="num">{product.reorderLevel}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      <div className="grid-2">
        <section className="card">
          <div className="card-head"><h2>Recent payments</h2><button className="btn btn-sm" onClick={() => go("credit")}>Credit</button></div>
          {data.recentPayments.length === 0 ? <EmptyState title="No payments recorded yet" /> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Customer</th><th>Method</th><th className="num">Amount</th><th>Date</th></tr></thead>
                <tbody>
                  {data.recentPayments.map((payment) => (
                    <tr key={payment._id}>
                      <td>{payment.customerId?.name || payment.customerId?.whatsappPhone || "-"}</td>
                      <td>{payment.paymentMethod?.replace("_", " ")}</td>
                      <td className="num">{formatMoney(payment.amount)}</td>
                      <td className="nowrap">{formatDate(payment.paymentDate || payment.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="card">
          <div className="card-head">
            <h2>Recent activity</h2>
            <button className="btn btn-sm" onClick={() => go("conversations")}>{data.activeConversations} active chats</button>
          </div>
          {data.recentMessages.length === 0 ? <EmptyState title="No messages yet" /> : (
            <div className="table-wrap">
              <table>
                <tbody>
                  {data.recentMessages.map((message) => (
                    <tr key={message._id}>
                      <td>
                        <strong>{message.direction === "INBOUND" ? "From" : "To"} {message.customerId?.name || message.customerId?.whatsappPhone || message.senderPhone || message.recipientPhone || "unknown"}</strong>
                        <div className="muted small">
                          {message.type !== "text" && <strong>{{ image: "Photo", audio: "Voice note", document: "PDF" }[message.type] || "Attachment"}: </strong>}
                          {(message.text || message.extractedText || (message.type === "text" ? "" : "processing...")).slice(0, 90)}
                        </div>
                      </td>
                      <td className="nowrap muted small">{formatDateTime(message.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </>
  );
}
