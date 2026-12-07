export const BRAND = {
  name: "TradeFlow AI",
  subtitle: "Wholesale Commerce & Operations Platform",
  tagline: "Smarter Ordering. Intelligent Inventory. Better Business.",
};

export function LogoMark({ size = 34 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" role="img" aria-label={BRAND.name} className="logo-mark">
      <rect width="64" height="64" rx="14" fill="#0b1f3a" />
      <rect x="1" y="1" width="62" height="62" rx="13" fill="none" stroke="#1e3a5f" strokeWidth="2" />
      <path d="M14 22h24" stroke="#ffffff" strokeWidth="6" strokeLinecap="round" />
      <path d="M26 22v24" stroke="#ffffff" strokeWidth="6" strokeLinecap="round" />
      <path d="M34 40c6 0 9-4 16-4" stroke="#14b8a6" strokeWidth="5" strokeLinecap="round" fill="none" />
      <circle cx="50" cy="22" r="4" fill="#14b8a6" />
    </svg>
  );
}

export function Logo({ compact = false, inverse = false }) {
  return (
    <div className={`logo ${inverse ? "logo-inverse" : ""}`}>
      <LogoMark />
      <div className="logo-text">
        <strong>TradeFlow<span> AI</span></strong>
        {!compact && <small>{BRAND.subtitle}</small>}
      </div>
    </div>
  );
}
