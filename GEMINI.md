# Proje Kuralları (turkish-bank-mcp)

- `.env` ve `.secrets/` altındaki dosyalar kesinlikle okunmaz, yazılmaz ve loglanmaz.
- TypeScript `strict` ve `noUncheckedIndexedAccess` kurallarına uy; `any` kullanma.
- Yeni npm bağımlılığı ekleme; tüm testlerde gerçek ağ çağrısı yapma.
- Mevcut 5 MCP aracının adları (`banking_list_accounts`, `banking_get_account_balance`, `banking_get_transactions` ve diğerleri), `inputSchema` şemaları, `{ correlationId, data }` / `{ error, correlationId }` yanıt zarfları ve `maskIban` / `maskCardNumber` / `maskTckn` formatları açıkça istenmedikçe değiştirilmez.
- `stdout` yalnızca MCP JSON-RPC içindir; tüm loglar sanitize edilerek `stderr`'e gider.
- Her görev sonunda `npm run check`, `npm run test:coverage` ve `git diff --check` çalıştırılır.
