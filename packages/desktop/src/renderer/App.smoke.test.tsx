// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "./App";
import { applyThemeToDocument, createTheme } from "./domain/theme";

describe("desktop renderer smoke", () => {
  it("renders placeholder App and applies Ink & Mist theme variables", () => {
    const theme = createTheme("dark");
    applyThemeToDocument(theme, document);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.getPropertyValue("--bg")).toBe("#0D0F0B");

    const { getByText } = render(<App />);
    expect(getByText("AI Chat Desktop").textContent).toBe("AI Chat Desktop");
  });
});
