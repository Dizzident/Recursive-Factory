import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./app/**/*.{js,ts,jsx,tsx,mdx}",
    "./components/**/*.{js,ts,jsx,tsx,mdx}"
  ],
  theme: {
    extend: {
      colors: {
        bg: "#000000",
        panel: "#111111",
        panelSoft: "#171717",
        text: "#f5f5f5",
        muted: "#a3a3a3",
        accent: "#ec4899",
        accentAlt: "#4a6fa5",
        success: "#22c55e",
        warning: "#f59e0b",
        danger: "#ef4444"
      }
    }
  },
  plugins: []
};

export default config;
