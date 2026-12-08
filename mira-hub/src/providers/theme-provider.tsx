"use client";

import { createContext, useContext, useEffect, useState } from "react";

type Theme = "light" | "dark";
const ThemeContext = createContext<{ theme: Theme; toggleTheme: () => void }>({
  theme: "light",
  toggleTheme: () => {},
});

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setTheme] = useState<Theme>("light");

  useEffect(() => {
    let stored: Theme | null = null;
    try {
      stored = localStorage.getItem("hub_theme") as Theme | null;
    } catch {
      // Use the system theme when storage is blocked.
    }
    const initial: Theme = stored
      ?? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    document.documentElement.classList.toggle("dark", initial === "dark");
    const timeout = window.setTimeout(() => setTheme(initial), 0);
    return () => window.clearTimeout(timeout);
  }, []);

  function toggleTheme() {
    setTheme(prev => {
      const next = prev === "light" ? "dark" : "light";
      try {
        localStorage.setItem("hub_theme", next);
      } catch {
        // The theme still applies for this page.
      }
      document.documentElement.classList.toggle("dark", next === "dark");
      return next;
    });
  }

  return <ThemeContext.Provider value={{ theme, toggleTheme }}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  return useContext(ThemeContext);
}
