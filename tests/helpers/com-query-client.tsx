import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

/**
 * `wrapper` do Testing Library para quem monta o `Composer` sem montar o provider.
 *
 * Fork Axis: o Composer lê o `QueryClient` (a bolha otimista do envio vem de
 * `useEnviosDeMidia`), coisa que o Composer da upstream não faz. Os testes que a
 * upstream escreve para ele renderizam sem provider e quebram com "No QueryClient
 * set"; este wrapper resolve sem mockar o hook.
 *
 * O cliente fica em `useState`: com `wrapper`, o `rerender` continua dentro do
 * MESMO provider (um cliente novo a cada render perderia o cache entre eles).
 */
export function ComQueryClient({ children }: { children: ReactNode }) {
  const [cliente] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return <QueryClientProvider client={cliente}>{children}</QueryClientProvider>;
}
