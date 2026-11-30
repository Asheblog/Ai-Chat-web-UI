import type { ResolvedColorScheme } from "../shared/types";

export const TITLEBAR_HEIGHT = 44;

export type TitleBarOverlayOptions = {
  color: string;
  symbolColor: string;
  height: number;
};

export type WindowChromeOptions =
  | {
      titleBarStyle: "hiddenInset";
      backgroundColor: string;
      trafficLightPosition: { x: number; y: number };
    }
  | {
      titleBarStyle: "hidden";
      titleBarOverlay: TitleBarOverlayOptions;
      backgroundColor: string;
      autoHideMenuBar: false;
    };

export function getWindowBackgroundColor(scheme: ResolvedColorScheme = "light"): string {
  return scheme === "dark" ? "#0D0F0B" : "#F6F6F2";
}

export function getTitleBarOverlayOptions(
  scheme: ResolvedColorScheme = "light",
): TitleBarOverlayOptions {
  if (scheme === "dark") {
    return {
      color: "#0D0F0B",
      symbolColor: "#ECEEE7",
      height: TITLEBAR_HEIGHT,
    };
  }
  return {
    color: "#F6F6F2",
    symbolColor: "#14161A",
    height: TITLEBAR_HEIGHT,
  };
}

export function getWindowChromeOptions(
  platform: NodeJS.Platform | string,
  scheme: ResolvedColorScheme = "light",
): WindowChromeOptions {
  const backgroundColor = getWindowBackgroundColor(scheme);

  if (platform === "darwin") {
    return {
      titleBarStyle: "hiddenInset",
      backgroundColor,
      trafficLightPosition: { x: 15, y: 15 },
    };
  }

  return {
    titleBarStyle: "hidden",
    titleBarOverlay: getTitleBarOverlayOptions(scheme),
    backgroundColor,
    autoHideMenuBar: false,
  };
}
