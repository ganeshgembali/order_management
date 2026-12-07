import { BarChart, STATUS_COLORS } from "../components/Charts.jsx";
import {
  EmptyState, ErrorState, Icon, Skeleton, StatusBadge, formatCompactMoney, formatDate, formatDateTime, formatMoney, useLoad,
} from "../components/ui.jsx";

const MESSAGE_KIND = { image: ["image", "Photo"], audio: ["mic", "Voice note"], document: ["file", "PDF"] };

function Alerts({ data, go }) {
  const alerts = [
    data.pendingApprovals > 0 && { tone: "warning", icon: "orders", value: data.pendingApprovals, text: "orders waiting for approval", page: "orders" },
    data.heldOrders > 0 && { tone: "warning", icon: "alert", value: data.heldOrders, text: "orders on hold", page: "orders" },
    data.overdueAmount > 0 && { tone: "danger", icon: "clock", value: formatCompactMoney(data.overdueAmount), text: `overdue across ${data.overdueAccounts} account${data.overdueAccounts === 1 ? "" : "s"}`, page: "credit" },
    data.lowStockProducts.length > 0 && { tone: "danger", icon: "products", value: data.lowStockProducts.length, text: "products at or below reorder level", page: "products" },
    data.mediaNeedsReview > 0 && { tone: "info", icon: "inbox", value: data.mediaNeedsReview, text: "media files need review", page: "settings" },
  ].filter(Boolean);
  if (!alerts.length) {
    return <div className="all-clear"><Icon name="check" /> Nothing needs your attention right now.</div>;
  }
  return (
    <div className="dash-alerts" role="list" aria-label="Needs attention">
      {alerts.map((alert, index) => (
        <button key={alert.text} role="listitem" className={`dash-alert tone-${alert.tone}`} style={{ animationDelay: `${index * 40}ms` }} onClick={() => go(alert.page)}>
          <Icon name={alert.icon} />
          <div><strong>{alert.value}</strong><span>{alert.text}</span></div>
        </button>
      ))}
    </div>
  );
}

function Pipeline({ counts }) {
  const max = Math.max(1, ...counts.map((row) => row.count));
  return (
    <div className="pipeline">
      {counts.map((row) => (
        <div key={row.status} className="pipeline-row">
          <span style={{ textTransform: "capitalize" }}>{row.status.replace(/_/g, " ").toLowerCase()}</span>
          <div className="meter"><div style={{ width: `${(row.count / max) * 100}%`, background: STATUS_COLORS[row.status] }} /></div>
          <strong className="num">{row.count}</strong>
        </div>
      ))}
    </div>
  );
}

export default function Dashboard({ api, refreshKey, openCustomer, go }) {
  const { data, loading, error, reload } = useLoad(() => api("/api/admin/dashboard"), [refreshKey]);
  if (loading && !data) return <div className="card"><Skeleton rows={6} label="Loading dashboard..." /></div>;
  if (error) return <div className="card"><ErrorState message={error} onRetry={reload} /></div>;

  const series = data.salesSeries || [];
  const periodTotal = series.reduce((sum, row) => sum + Number(row.amount || 0), 0);
  const periodOrders = series.reduce((sum, row) => sum + Number(row.orders || 0), 0);
  const openOrders = data.pendingApprovals + data.heldOrders + (data.needsClarificationOrders || 0);

  return (
    <>
      <Alerts data={data} go={go} />

      <section className="metrics" aria-label="Key figures">
        <article className="metric accent"><span><Icon name="trend" /> Approved sales</span><strong>{formatMoney(data.approvedRevenue)}</strong><small>{data.approvedOrders} approved order{data.approvedOrders === 1 ? "" : "s"}</small></article>
        <article className="metric"><span><Icon name="orders" /> Total orders</span><strong>{data.totalOrders}</strong><small>{openOrders} open</small></article>
        <article className="metric"><span><Icon name="clock" /> Pending approval</span><strong>{data.pendingApprovals}</strong><small>{data.heldOrders} on hold</small></article>
        <article className={`metric ${data.overdueAmount > 0 ? "alert" : ""}`}><span><Icon name="wallet" /> Receivables</span><strong>{formatMoney(data.totalReceivables)}</strong><small>{formatMoney(data.overdueAmount)} overdue</small></article>
        <article className="metric"><span><Icon name="customers" /> Customers</span><strong>{data.totalCustomers}</strong><small>{data.activeConversations} active chats</small></article>
      </section>

      <div className="grid-main">
        <section className="card">
          <div className="card-head">
            <h2>Approved sales · last 14 days</h2>
            <button className="btn btn-sm" onClick={() => go("reports")}><Icon name="reports" /> Reports</button>
          </div>
          <div className="card-body">
            <div className="chart-total">
              <strong>{formatMoney(periodTotal)}</strong>
              <span className="muted">{periodOrders} order{periodOrders === 1 ? "" : "s"} approved</span>
            </div>
            {series.some((row) => row.amount > 0)
              ? <BarChart data={series} />
              : <EmptyState title="No approved sales in the last 14 days" icon="trend">Approved orders appear here by approval date.</EmptyState>}
          </div>
        </section>
        <section className="card">
          <div className="card-head"><h2>Order pipeline</h2></div>
          <div className="card-body">
            {(data.statusCounts || []).some((row) => row.count)
              ? <Pipeline counts={data.statusCounts} />
              : <EmptyState title="No orders yet" icon="orders" />}
          </div>
        </section>
      </div>

      <div className="grid-main">
        <section className="card">
          <div className="card-head"><h2>Recent orders</h2><button className="btn btn-sm" onClick={() => go("orders")}>View all <Icon name="chevronRight" /></button></div>
          {data.recentOrders.length === 0 ? <EmptyState title="No orders yet" icon="orders">Orders placed on WhatsApp appear here.</EmptyState> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Order</th><th>Customer</th><th className="num">Total</th><th>Status</th></tr></thead>
                <tbody>
                  {data.recentOrders.map((order) => (
                    <tr key={order._id}>
                      <td><strong>{order.orderNumber}</strong><div className="muted small">{formatDate(order.createdAt)}</div></td>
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

        <div style={{ display: "grid", gap: 20, alignContent: "start" }}>
          <section className="card">
            <div className="card-head"><h2>Media processing</h2><button className="btn btn-sm" onClick={() => go("settings")}>Queue</button></div>
            <div className="media-stats">
              <div><strong>{data.mediaInProgress ?? 0}</strong><span>In progress</span></div>
              <div><strong className={data.mediaNeedsReview > 0 ? "danger-text" : ""}>{data.mediaNeedsReview ?? 0}</strong><span>Need review</span></div>
              <div><strong>{data.activeConversations}</strong><span>Active chats</span></div>
            </div>
          </section>
          <section className="card">
            <div className="card-head"><h2>Low stock</h2><button className="btn btn-sm" onClick={() => go("products")}>Inventory</button></div>
            {data.lowStockProducts.length === 0 ? <EmptyState title="Stock levels are healthy" icon="check" /> : (
              <ul className="list">
                {data.lowStockProducts.slice(0, 6).map((product) => (
                  <li key={product._id}>
                    <div className="list-main"><strong>{product.name}</strong><span>Reorder at {product.reorderLevel}</span></div>
                    <strong className="danger-text nowrap">{product.stock} {product.unit}</strong>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>

      <div className="grid-2">
        <section className="card">
          <div className="card-head"><h2>Customer activity</h2><button className="btn btn-sm" onClick={() => go("conversations")}>Inbox</button></div>
          {data.recentMessages.length === 0 ? <EmptyState title="No messages yet" icon="conversations" /> : (
            <ul className="list">
              {data.recentMessages.slice(0, 7).map((message) => {
                const [icon, kind] = MESSAGE_KIND[message.type] || ["conversations", null];
                const who = message.customerId?.name || message.customerId?.whatsappPhone || message.senderPhone || message.recipientPhone || "unknown";
                const inbound = message.direction === "INBOUND";
                return (
                  <li key={message._id}>
                    <span className={`list-icon ${inbound ? "in" : ""}`}><Icon name={icon} /></span>
                    <div className="list-main" style={{ flex: 1 }}>
                      <strong>{inbound ? who : `To ${who}`}</strong>
                      <span>{kind ? `${kind}: ` : ""}{message.text || message.extractedText || (kind ? "processing..." : "")}</span>
                    </div>
                    <span className="muted small nowrap">{formatDateTime(message.createdAt)}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
        <section className="card">
          <div className="card-head"><h2>Recent payments</h2><button className="btn btn-sm" onClick={() => go("credit")}>Credit</button></div>
          {data.recentPayments.length === 0 ? <EmptyState title="No payments recorded yet" icon="wallet" /> : (
            <ul className="list">
              {data.recentPayments.map((payment) => (
                <li key={payment._id}>
                  <div className="list-main">
                    <strong>{payment.customerId?.name || payment.customerId?.whatsappPhone || "-"}</strong>
                    <span>{payment.paymentMethod?.replace("_", " ")} · {formatDate(payment.paymentDate || payment.createdAt)}</span>
                  </div>
                  <strong className="num">{formatMoney(payment.amount)}</strong>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}
