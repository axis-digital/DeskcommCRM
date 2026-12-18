"use client";

import { Info } from "@/lib/ui/icons";
import type { ReactNode } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/**
 * O "i" que guarda a explicação longa.
 *
 * A tela de Conversões dizia tudo de uma vez, e o que era essencial (o que o campo
 * faz) se perdia no meio do que era detalhe (por que, quando, exceções). Aqui o texto
 * visível fica curto e o resto mora num balão que abre ao toque ou ao Enter/Espaço.
 * O botão leva `aria-label`: ícone sozinho não diz nada a um leitor de tela.
 */
export function DicaDeAjuda({
  rotulo,
  children,
  className = "",
}: {
  /** O que o botão anuncia ao leitor de tela, já traduzido. */
  rotulo: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={rotulo}
          className={`relative inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors after:absolute after:-inset-2 hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden data-[state=open]:bg-muted data-[state=open]:text-foreground ${className}`}
        >
          <Info aria-hidden="true" className="size-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label={rotulo}
        collisionPadding={12}
        className="flex max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 overflow-y-auto p-3 text-sm leading-snug"
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}
