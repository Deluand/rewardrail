/** @type {import('tailwindcss').Config} */
// Tokens mirror frontend/DESIGN.md — change them there first.
module.exports = {
  content: ["./src/**/*.{js,ts,jsx,tsx,mdx}"],
  theme: {
    extend: {
      colors: {
        canvas: "#0E1014",
        raised: "#16191F",
        sunken: "#1C2028",
        hover: "#232833",
        hairline: "#262B35",
        ink: {
          DEFAULT: "#F2F4F8",
          2: "#9AA3B2",
          3: "#7E8899",
        },
        brand: "#0033AD",
        action: {
          DEFAULT: "#2659E8",
          hover: "#3468F5",
          tint: "#111D3D",
          soft: "#7FA2FF",
        },
        positive: "#3FCF8E",
        caution: "#F2B54A",
        critical: "#F2555A",
      },
      fontFamily: {
        sans: ["var(--font-inter)", "ui-sans-serif", "system-ui", "sans-serif"],
        mono: ["var(--font-mono)", "ui-monospace", "SFMono-Regular", "monospace"],
      },
      fontSize: {
        display: ["2.25rem", { lineHeight: "1.1", letterSpacing: "-0.02em", fontWeight: "500" }],
        headline: ["1.5rem", { lineHeight: "1.2", letterSpacing: "-0.01em", fontWeight: "600" }],
        title: ["1rem", { lineHeight: "1.4", fontWeight: "600" }],
        body: ["0.9375rem", { lineHeight: "1.5" }],
        label: ["0.8125rem", { lineHeight: "1.3", fontWeight: "500" }],
      },
      borderRadius: {
        sm: "10px",
        md: "16px",
        lg: "20px",
        xl: "24px",
      },
      boxShadow: {
        overlay: "0 12px 32px rgba(0, 0, 0, 0.45)",
      },
      transitionTimingFunction: {
        "out-expo": "cubic-bezier(0.16, 1, 0.3, 1)",
      },
    },
  },
  plugins: [],
};
