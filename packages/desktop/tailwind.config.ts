import type { Config } from "tailwindcss"

/**
 * 桌面端 Tailwind 只服务于「复用 Web 完整设置界面」这一块：
 * - `preflight: false`：绝不重置桌面端既有的聊天 / 标题栏 / Markdown 样式；
 * - 与桌面 `tokens.css` 同名的 12 个变量统一映射到 `--ws-*`，避免与桌面既有 hex 变量冲突；
 * - 其余变量沿用 Web 的 `hsl(var(--...))` 语义，保证两端口径一致。
 */
const config: Config = {
  darkMode: ["class"],
  corePlugins: { preflight: false },
  content: [
    './src/renderer/**/*.{ts,tsx}',
    '../frontend/src/components/settings/**/*.{ts,tsx}',
    '../frontend/src/components/ui/**/*.{ts,tsx}',
    '../frontend/src/components/task-trace/**/*.{ts,tsx}',
    '../frontend/src/features/settings/**/*.{ts,tsx}',
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: ["var(--font-ui)"],
        mono: ["var(--font-mono)"],
      },
      fontSize: {
        micro: ["0.75rem", { lineHeight: "1.25" }],
        caption: ["0.75rem", { lineHeight: "1.35" }],
        "title-s": ["1rem", { lineHeight: "1.35", fontWeight: "600" }],
        "title-m": ["1.125rem", { lineHeight: "1.35", fontWeight: "600" }],
        "title-l": ["1.25rem", { lineHeight: "1.3", fontWeight: "600" }],
        display: ["1.75rem", { lineHeight: "1.15", fontWeight: "600" }],
        "display-lg": ["2rem", { lineHeight: "1.1", fontWeight: "600" }],
      },
      spacing: {
        "space-1": "var(--space-1)",
        "space-2": "var(--space-2)",
        "space-3": "var(--space-3)",
        "space-4": "var(--space-4)",
        "space-5": "var(--space-5)",
        "space-6": "var(--space-6)",
      },
      colors: {
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        primary: {
          DEFAULT: "hsl(var(--ws-primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        surface: {
          DEFAULT: "hsl(var(--ws-surface))",
          subtle: "hsl(var(--ws-surface-subtle))",
          hover: "hsl(var(--ws-surface-hover))",
        },
        border: "hsl(var(--ws-border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        canvas: "hsl(var(--background))",
        borderStrong: "hsl(var(--ws-border-strong))",
        ink: {
          DEFAULT: "hsl(var(--foreground))",
          secondary: "hsl(var(--muted-foreground))",
          tertiary: "hsl(var(--ink-tertiary))",
        },
        signal: {
          DEFAULT: "hsl(var(--ws-primary))",
          soft: "hsl(var(--signal-soft))",
          text: "hsl(var(--ws-signal-text))",
        },
        userBubble: "hsl(var(--ws-user-bubble))",
        codeBg: "hsl(var(--ws-code-bg))",
        success: "hsl(var(--ws-success))",
        warning: "hsl(var(--ws-warning))",
      },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
        "fade-in": {
          from: { opacity: "0" },
          to: { opacity: "1" },
        },
        "slide-in-from-top": {
          from: { transform: "translateY(-100%)" },
          to: { transform: "translateY(0)" },
        },
        "slide-in-from-bottom": {
          from: { transform: "translateY(100%)" },
          to: { transform: "translateY(0)" },
        },
        typing: {
          "0%, 60%, 100%": { opacity: "1" },
          "30%": { opacity: "0.5" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
        "fade-in": "fade-in 0.2s ease-out",
        "slide-in-from-top": "slide-in-from-top 0.2s ease-out",
        "slide-in-from-bottom": "slide-in-from-bottom 0.2s ease-out",
        typing: "typing 1.4s ease-in-out infinite",
      },
    },
  },
  plugins: [require("tailwindcss-animate")],
}

export default config
