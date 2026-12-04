import "./App.css";

const services = [
  {
    name: "Backend API",
    detail: "Express and MongoDB",
    status: "Available at localhost:5000",
  },
  {
    name: "AI service",
    detail: "FastAPI service scaffold",
    status: "Available at localhost:8000",
  },
  {
    name: "Admin interface",
    detail: "React application scaffold",
    status: "Dashboard features are not connected yet",
  },
];

function App() {
  return (
    <main className="setup-page">
      <header className="setup-header">
        <div className="brand-mark" aria-hidden="true">
          OM
        </div>
        <div>
          <p className="eyebrow">WHOLESALE OPERATIONS</p>
          <h1>Order Management Agent</h1>
        </div>
      </header>

      <section className="welcome-card" aria-labelledby="welcome-title">
        <p className="eyebrow">PROJECT SETUP</p>
        <h2 id="welcome-title">Your application workspace is ready.</h2>
        <p>
          The frontend, backend, and AI service run independently. Business
          workflows and dashboard data will be added in later implementation
          phases.
        </p>
      </section>

      <section className="service-list" aria-label="Application services">
        {services.map((service, index) => (
          <article className="service-card" key={service.name}>
            <div className="service-number">0{index + 1}</div>
            <div>
              <h3>{service.name}</h3>
              <p>{service.detail}</p>
              <span>{service.status}</span>
            </div>
          </article>
        ))}
      </section>

      <footer className="setup-footer">
        <span className="status-dot" />
        Phase 1 · Application structure
      </footer>
    </main>
  );
}

export default App;
