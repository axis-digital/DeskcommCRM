import { createServer, type Server } from "node:http";

export interface SessaoDoReceptor {
  name: string;
  status: string;
  config: Record<string, unknown>;
  engine: { engine: "NOWEB" };
  me: { id: string; pushName: string } | null;
}

/** Protocolo HTTP local com estado; não autentica um aparelho WhatsApp real. */
export async function receptorDeReconexao(origem: string) {
  const alvo = new URL(origem);
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(alvo.hostname)) {
    throw new Error("O receptor de teste exige uma origem local.");
  }
  const sessoes = new Map<string, SessaoDoReceptor>();
  const operacoes: Array<{
    metodo: string;
    caminho: string;
    config?: Record<string, unknown>;
    status?: number;
  }> = [];
  const ausencia = { statusCode: 404, error: "Not Found", message: "Session not found" };
  const servidor: Server = createServer((req, res) => {
    let bruto = "";
    req.on("data", (parte: Buffer) => {
      bruto += parte.toString("utf8");
    });
    req.on("end", () => {
      const metodo = req.method ?? "";
      const caminho = new URL(req.url ?? "/", origem).pathname;
      const operacao: (typeof operacoes)[number] = { metodo, caminho };
      const json = (status: number, dado: unknown) => {
        operacao.status = status;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(dado));
      };
      let corpo: { name?: string; config?: Record<string, unknown> } = {};
      try {
        corpo = bruto ? (JSON.parse(bruto) as typeof corpo) : {};
      } catch {
        return json(400, {});
      }
      if (corpo.config) operacao.config = structuredClone(corpo.config);
      operacoes.push(operacao);
      if (metodo === "GET" && caminho === "/api/server/version")
        return json(200, { engine: "NOWEB", version: "2026.7.2", tier: "PLUS" });
      if (metodo === "GET" && caminho === "/api/sessions") return json(200, [...sessoes.values()]);
      if (metodo === "POST" && caminho === "/api/sessions") {
        const nome = corpo.name;
        if (!nome) return json(400, {});
        if (sessoes.has(nome))
          return json(422, {
            statusCode: 422,
            error: "Unprocessable Entity",
            message: `Session '${nome}' already exists. Use PUT to update it.`,
          });
        const sessao: SessaoDoReceptor = {
          name: nome,
          status: "STOPPED",
          config: corpo.config ?? {},
          engine: { engine: "NOWEB" },
          me: null,
        };
        sessoes.set(nome, sessao);
        return json(201, sessao);
      }
      const rota = /^\/api\/sessions\/([^/]+)(?:\/(start|stop|logout))?$/.exec(caminho);
      if (rota) {
        const nome = decodeURIComponent(rota[1]!);
        const sessao = sessoes.get(nome);
        if (!sessao) return json(404, ausencia);
        if (metodo === "GET") return json(200, sessao);
        if (metodo === "DELETE") {
          sessoes.delete(nome);
          return json(200, {});
        }
        if (metodo === "PUT") {
          sessao.config = corpo.config ?? {};
          return json(200, sessao);
        }
        if (metodo === "POST") {
          if (rota[2] === "start") sessao.status = sessao.me ? "WORKING" : "SCAN_QR_CODE";
          if (rota[2] === "stop") sessao.status = "STOPPED";
          if (rota[2] === "logout") {
            sessao.status = "STOPPED";
            sessao.me = null;
          }
          return json(201, sessao);
        }
      }
      if (metodo === "GET" && /^\/api\/[^/]+\/auth\/qr$/.test(caminho)) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(
          Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
            "base64",
          ),
        );
        return;
      }
      if (metodo === "GET" && /\/(groups|chats|contacts\/all)$/.test(caminho)) return json(200, []);
      if (metodo === "POST" && /\/(sendSeen|startTyping|stopTyping)$/.test(caminho))
        return json(200, {});
      return json(404, ausencia);
    });
  });
  await new Promise<void>((resolve, reject) => {
    servidor.once("error", reject);
    servidor.listen(Number(alvo.port), alvo.hostname, resolve);
  });
  return {
    sessoes,
    operacoes,
    conectar(nome: string, numero: string) {
      const sessao = sessoes.get(nome);
      if (!sessao) throw new Error("Sessão de teste ausente.");
      sessao.status = "WORKING";
      sessao.me = { id: `${numero}@c.us`, pushName: "Número de teste" };
    },
    async fechar() {
      await new Promise<void>((resolve) => servidor.close(() => resolve()));
    },
  };
}
