/**
 * Osobny modul, bo build Astro dokleja do calego `import.meta.env` wartosci zmiennych,
 * ktorych nazwy padaja w tym samym pliku. Zadnych nazw zmiennych tutaj, takze w komentarzu.
 */
export function read_dev_env(name: string): unknown {
  try {
    if (import.meta.env.DEV) {
      return (import.meta.env as Record<string, unknown>)[name];
    }
  } catch {
    // Specy importuja ten modul w golym Node, gdzie tego obiektu nie ma.
  }
  return undefined;
}
