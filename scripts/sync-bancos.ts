// Sincroniza manualmente as contas do MeuPluggy e mostra os saldos.
// Uso: docker compose exec assessor npm run sync:bancos
import { sincronizar, saldos } from "../src/pluggy.ts";
import { brl } from "../src/util.ts";

const dias = Number(process.argv[2] ?? 90);
console.log(await sincronizar(dias));
for (const s of await saldos()) console.log(`${s.conta} (${s.tipo}): ${brl(s.saldo)}`);
