import { Question } from "@/lib/ui/icons";
import Link from "next/link";
import type { ReactNode } from "react";

import { DicaDeAjuda } from "./_dica";

/**
 * A moldura da tela de Conversões: o que dá a cada bloco um NOME, um lugar e um estado.
 *
 * Antes, a aba Configuração era uma pilha de 14 formulários sem título (o da Meta nem
 * dizia "Meta"), e quem chegava não sabia onde uma plataforma terminava e outra começava.
 * Estes componentes só desenham — não leem dado nem decidem regra. Quem decide o estado
 * (conectada, pausada, pendências) é a página, que já lê tudo isso.
 *
 * Hierarquia, de cima para baixo: seção (h2, uma por plataforma ou assunto) → rótulo de
 * subgrupo (h3 em caixa-alta pequena: "Conexão", "Regras por etapa") → cartão do formulário.
 * O estado nunca vai só em cor: o selo leva ponto + texto, e a navegação lateral leva o
 * mesmo texto para leitor de tela.
 */

/**
 * Quem passa `dica` passa também o rótulo do botão, já traduzido: um default aqui vazaria
 * português para quem escolheu espanhol, e o guarda de i18n não enxerga valor padrão.
 */
export type ComDica =
  { dica: ReactNode; rotuloDaDica: string } | { dica?: undefined; rotuloDaDica?: undefined };

export type TomDoEstado = "ok" | "atencao" | "neutro";

export interface EstadoDaSecao {
  rotulo: string;
  tom: TomDoEstado;
}

const COR_DO_PONTO: Record<TomDoEstado, string> = {
  ok: "bg-emerald-500",
  atencao: "bg-amber-500",
  neutro: "bg-muted-foreground/50",
};

export function SeloDeEstado({ estado }: { estado: EstadoDaSecao }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border bg-muted/40 px-2.5 py-1 text-xs font-medium">
      <span aria-hidden="true" className={`size-2 rounded-full ${COR_DO_PONTO[estado.tom]}`} />
      {estado.rotulo}
    </span>
  );
}

export function SecaoDeConversoes({
  id,
  titulo,
  descricao,
  estado,
  dica,
  rotuloDaDica,
  ajuda,
  children,
}: {
  id: string;
  titulo: string;
  descricao: string;
  estado?: EstadoDaSecao;
  /** Link da central de ajuda para esta plataforma (ex.: como gerar o token). */
  ajuda?: { href: string; rotulo: string };
  children: ReactNode;
} & ComDica) {
  return (
    <section
      id={id}
      aria-labelledby={`titulo-${id}`}
      className="flex scroll-mt-6 flex-col gap-4 border-t pt-6 first:border-t-0 first:pt-0"
    >
      <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <h2 id={`titulo-${id}`} className="text-lg leading-tight font-semibold tracking-tight">
              {titulo}
            </h2>
            {dica ? <DicaDeAjuda rotulo={rotuloDaDica}>{dica}</DicaDeAjuda> : null}
          </div>
          <p className="mt-0.5 max-w-2xl text-sm leading-snug text-muted-foreground">{descricao}</p>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          {ajuda ? (
            <Link
              href={ajuda.href}
              className="inline-flex items-center gap-1 rounded-sm text-xs font-medium text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
            >
              <Question aria-hidden="true" className="size-3.5" />
              {ajuda.rotulo}
            </Link>
          ) : null}
          {estado ? <SeloDeEstado estado={estado} /> : null}
        </div>
      </header>
      {children}
    </section>
  );
}

export function SubgrupoDeConversoes({
  titulo,
  descricao,
  dica,
  rotuloDaDica,
  children,
}: {
  titulo: string;
  descricao?: string;
  children: ReactNode;
} & ComDica) {
  return (
    <div className="flex flex-col gap-2">
      <div>
        <div className="flex items-center gap-1.5">
          <h3 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
            {titulo}
          </h3>
          {dica ? <DicaDeAjuda rotulo={rotuloDaDica}>{dica}</DicaDeAjuda> : null}
        </div>
        {descricao ? (
          <p className="mt-0.5 max-w-2xl text-sm leading-snug text-muted-foreground">{descricao}</p>
        ) : null}
      </div>
      {children}
    </div>
  );
}

export interface ItemDaNavegacao {
  id: string;
  rotulo: string;
  estado?: EstadoDaSecao;
}

/** Índice da página: âncoras para as seções, sem JavaScript. Fixo ao lado em telas largas. */
export function NavegacaoDeConversoes({
  titulo,
  rotuloDaNavegacao,
  itens,
}: {
  titulo: string;
  rotuloDaNavegacao: string;
  itens: ItemDaNavegacao[];
}) {
  return (
    <nav aria-label={rotuloDaNavegacao} className="min-w-0 lg:sticky lg:top-0 lg:self-start">
      <p className="mb-2 hidden text-xs font-semibold tracking-wider text-muted-foreground uppercase lg:block">
        {titulo}
      </p>
      <ul className="flex gap-2 overflow-x-auto pb-1 lg:flex-col lg:gap-0.5 lg:overflow-visible lg:pb-0">
        {itens.map((item) => (
          <li key={item.id} className="shrink-0">
            <a
              href={`#${item.id}`}
              className="flex min-h-10 items-center gap-2 rounded-md border px-3 py-2 text-sm whitespace-nowrap text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden lg:border-transparent"
            >
              <span
                aria-hidden="true"
                className={`size-2 shrink-0 rounded-full ${COR_DO_PONTO[item.estado?.tom ?? "neutro"]}`}
              />
              {item.rotulo}
              {item.estado ? <span className="sr-only">: {item.estado.rotulo}</span> : null}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
