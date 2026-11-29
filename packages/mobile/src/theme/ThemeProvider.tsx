import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { useColorScheme } from "react-native";
import type { BrandThemeColors } from "@aichat/shared";

import { normalizeBrandName, resolveBrandName } from "../branding";
import type { BrandingInfo } from "../types/mobile";
import {
  createTheme,
  resolveColorScheme,
  type AppTheme,
  type ResolvedColorScheme,
  type ThemeMode,
} from "./tokens";

type ThemeContextValue = {
  theme: AppTheme;
  themeMode: ThemeMode;
  resolvedScheme: ResolvedColorScheme;
  syncServerBrand: boolean;
  brandTheme: BrandThemeColors | null;
  brandText: string | null;
  brandName: string;
  setThemeMode: (mode: ThemeMode) => void;
  setSyncServerBrand: (sync: boolean) => void;
  applyBranding: (branding: BrandingInfo | null | undefined) => void;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({
  children,
  initialMode = "system",
  initialSyncBrand = true,
  initialBrandTheme = null,
  initialBrandText = null,
}: {
  children: ReactNode;
  initialMode?: ThemeMode;
  initialSyncBrand?: boolean;
  initialBrandTheme?: BrandThemeColors | null;
  initialBrandText?: string | null;
}) {
  const systemScheme = useColorScheme();
  const [themeMode, setThemeMode] = useState<ThemeMode>(initialMode);
  const [syncServerBrand, setSyncServerBrand] = useState<boolean>(initialSyncBrand);
  const [brandTheme, setBrandTheme] = useState<BrandThemeColors | null>(initialBrandTheme);
  const [brandText, setBrandText] = useState<string | null>(() =>
    normalizeBrandName(initialBrandText),
  );

  const resolvedScheme = useMemo(
    () => resolveColorScheme(themeMode, systemScheme),
    [systemScheme, themeMode],
  );

  const theme = useMemo(
    () => createTheme(resolvedScheme, syncServerBrand ? brandTheme : null),
    [brandTheme, resolvedScheme, syncServerBrand],
  );

  const brandName = useMemo(() => resolveBrandName(brandText), [brandText]);

  const applyBranding = useCallback((branding: BrandingInfo | null | undefined) => {
    if (!branding) {
      setBrandTheme(null);
      setBrandText(null);
      return;
    }
    const nextBrandTheme: BrandThemeColors = {
      brand_primary: branding.brand_primary,
      brand_primary_foreground: branding.brand_primary_foreground,
      brand_background: branding.brand_background,
      brand_surface: branding.brand_surface,
      brand_foreground: branding.brand_foreground,
      brand_muted_foreground: branding.brand_muted_foreground,
    };
    setBrandTheme((prev) =>
      prev &&
      prev.brand_primary === nextBrandTheme.brand_primary &&
      prev.brand_primary_foreground === nextBrandTheme.brand_primary_foreground &&
      prev.brand_background === nextBrandTheme.brand_background &&
      prev.brand_surface === nextBrandTheme.brand_surface &&
      prev.brand_foreground === nextBrandTheme.brand_foreground &&
      prev.brand_muted_foreground === nextBrandTheme.brand_muted_foreground
        ? prev
        : nextBrandTheme,
    );
    setBrandText(normalizeBrandName(branding.brand_text));
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme,
      themeMode,
      resolvedScheme,
      syncServerBrand,
      brandTheme,
      brandText,
      brandName,
      setThemeMode,
      setSyncServerBrand,
      applyBranding,
    }),
    [
      applyBranding,
      brandName,
      brandText,
      brandTheme,
      resolvedScheme,
      syncServerBrand,
      theme,
      themeMode,
    ],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useAppTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error("useAppTheme must be used inside ThemeProvider");
  }
  return ctx;
}
