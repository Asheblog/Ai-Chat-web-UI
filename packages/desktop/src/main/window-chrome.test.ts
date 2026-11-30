import { describe, expect, it } from "vitest";
import {
  getTitleBarOverlayOptions,
  getWindowChromeOptions,
  TITLEBAR_HEIGHT,
} from "./window-chrome";

describe("window-chrome", () => {
  it("uses 44px titlebar height across platforms", () => {
    expect(TITLEBAR_HEIGHT).toBe(44);
  });

  it("configures Ink & Mist Light and Dark titleBarOverlay for win32/linux", () => {
    expect(getTitleBarOverlayOptions("light")).toEqual({
      color: "#F6F6F2",
      symbolColor: "#14161A",
      height: 44,
    });

    expect(getTitleBarOverlayOptions("dark")).toEqual({
      color: "#0D0F0B",
      symbolColor: "#ECEEE7",
      height: 44,
    });

    expect(getWindowChromeOptions("win32", "light")).toEqual({
      titleBarStyle: "hidden",
      titleBarOverlay: { color: "#F6F6F2", symbolColor: "#14161A", height: 44 },
      backgroundColor: "#F6F6F2",
      autoHideMenuBar: false,
    });

    expect(getWindowChromeOptions("linux", "dark")).toEqual({
      titleBarStyle: "hidden",
      titleBarOverlay: { color: "#0D0F0B", symbolColor: "#ECEEE7", height: 44 },
      backgroundColor: "#0D0F0B",
      autoHideMenuBar: false,
    });
  });

  it("configures macOS hiddenInset traffic light geometry for Light and Dark", () => {
    expect(getWindowChromeOptions("darwin", "light")).toEqual({
      titleBarStyle: "hiddenInset",
      backgroundColor: "#F6F6F2",
      trafficLightPosition: { x: 15, y: 15 },
    });

    expect(getWindowChromeOptions("darwin", "dark")).toEqual({
      titleBarStyle: "hiddenInset",
      backgroundColor: "#0D0F0B",
      trafficLightPosition: { x: 15, y: 15 },
    });
  });
});
