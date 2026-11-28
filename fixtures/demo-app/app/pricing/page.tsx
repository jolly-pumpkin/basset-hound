const PLANS = [
  { name: 'Starter', price: '$0', blurb: 'For trying things out with a small team of up to three people' },
  { name: 'Team', price: '$8', blurb: 'Unlimited projects, saved filters and priority email support' },
  { name: 'Business', price: '$16', blurb: 'Single sign-on, audit history and a dedicated success manager' },
];

// PLANTED BUG overflow: at phone width the plan blurb box is fixed to 140 px with
// overflow hidden and no wrapping, so most of the text is cut off.
export default function Pricing() {
  return (
    <>
      <style>{`
        .blurb { overflow: hidden; }
        @media (max-width: 480px) { .blurb { width: 140px; white-space: nowrap; } }
      `}</style>
      <h1>Pricing</h1>
      <div className="cards">
        {PLANS.map((p) => (
          <section className="card" key={p.name}>
            <h2>{p.name}</h2>
            <p><strong>{p.price}</strong> per member per month</p>
            <p className="blurb" data-testid={`blurb-${p.name.toLowerCase()}`}>{p.blurb}</p>
          </section>
        ))}
      </div>
    </>
  );
}
