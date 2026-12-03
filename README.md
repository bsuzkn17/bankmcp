# Banking MCP Gateway

Banking MCP Gateway, Türk bankacılığı için salt okunur hesap bilgisi entegrasyonlarını araştırmak ve geliştirmek üzere hazırlanmış bir referans mimari/öğrenme prototipidir (v1.0.0). Bir MCP istemcisine (ör. LLM ajanı) stdio üzerinden 5 salt-okunur bankacılık aracı sunar. `OnurByte/TurkishBankMCP` çalışmasından türetilmiştir ve kaynak atfını korur.

Mimari ayrıntılar, güvenlik sınırları ve doğrulama matrisi için [ARCHITECTURE.md](./ARCHITECTURE.md) dosyasına bakın.

## Önemli kapsam ve uyumluluk notu

Bu proje lisanslı veya yetkilendirilmiş bir AISP değildir ve tek başına gerçek banka hesaplarına erişim yetkisi vermez. KVKK ve 5411 sayılı Kanun bakımından "uyumlu" veya "sertifikalı" olduğu iddia edilmez; mimari, ilgili ilkelerle hizalı ve uyumu destekleyecek şekilde tasarlandı. Gerçek kullanımdan önce gerekli izinler, sözleşmeler, güvenlik kontrolleri ve mevzuat değerlendirmeleri ayrıca tamamlanmalıdır.

Entegrasyon salt okunur hesap bilgisi kapsamındadır. Para transferi, ödeme başlatma veya kart yönetimi işlevleri sunulmaz.

## Hızlı başlangıç (mock mod)

Gereksinimler: Node.js 20 veya üzeri (CI Node.js 22 kullanır) ve npm.

```sh
npm ci
cp .env.example .env        # Windows PowerShell: Copy-Item .env.example .env
npm run check               # typecheck + birim testleri + build
npm run test:smoke          # build + derlenmiş sunucuyla uçtan uca MCP stdio smoke testi
```

`.env.example` varsayılan olarak `ENABLE_MOCK_BANKS=true` ile gelir; bu modda hiçbir ağ çağrısı yapılmaz ve yerleşik örnek hesap/işlem verileri kullanılır. Mock veriler gerçek müşteri verisi değildir.

Sunucuyu derleyip başlatmak için:

```sh
npm run build
npm start                   # node dist/index.js — MCP JSON-RPC stdio üzerinden konuşur
```

`stdout` yalnızca MCP JSON-RPC çerçeveleri içindir; tüm loglar redakte edilmiş tek satırlık JSON olarak `stderr`'e yazılır.

### Komutlar

| Komut | Açıklama |
| :--- | :--- |
| `npm run check` | TypeScript tür denetimi, Vitest birim testleri ve üretim derlemesi |
| `npm run test:coverage` | Birim testlerini v8 kapsam raporuyla çalıştırır |
| `npm run test:smoke` | Derler, ardından `dist/index.js`'i mock modda alt süreç olarak başlatıp `initialize`, `tools/list` ve 5 aracın tamamını gerçek JSON-RPC stdio üzerinden doğrular |
| `npm run build` / `npm start` | Derleme / derlenmiş sunucuyu çalıştırma |

Smoke testi alt süreci boş bir geçici dizinden ve açık bir mock ortamla başlatır; `.env` dosyası okunmaz. CI şu anda yalnızca `npm run check` çalıştırır.

## Ortam değişkenleri

Değişkenler başlangıçta `src/config/env.schema.ts` ile doğrulanır; geçersiz bir değer, değeri ifşa etmeden yalnızca değişken adıyla `ConfigurationError` üretir.

| Değişken | Zorunlu | Varsayılan | Açıklama |
| :--- | :--- | :--- | :--- |
| `NODE_ENV` | Evet | — | `development`, `test` veya `production` |
| `LOG_LEVEL` | Evet | — | `debug`, `info`, `warn` veya `error` |
| `ACTIVE_BANK_PROVIDER` | Evet | — | Aktif sağlayıcı; v1.0.0'da yalnızca `garanti` kayıtlıdır |
| `CIRCUIT_BREAKER_FAILURE_THRESHOLD` | Evet | — | Pozitif tam sayı; devrenin açılacağı ardışık hata sayısı |
| `CIRCUIT_BREAKER_RESET_TIMEOUT_MS` | Evet | — | Pozitif tam sayı (ms); devrenin yarı açık duruma geçme süresi |
| `API_REQUEST_TIMEOUT_MS` | Evet | — | Pozitif tam sayı (ms); her HTTP isteği için zaman aşımı |
| `ENABLE_MOCK_BANKS` | Evet | — | `true` veya `false` |
| `BANK_GARANTI_CLIENT_ID` | Canlı modda | `""` | OAuth istemci kimliği |
| `BANK_GARANTI_CLIENT_SECRET` | Canlı modda | `""` | OAuth istemci sırrı (inline) |
| `BANK_GARANTI_CLIENT_SECRET_FILE` | Hayır | — | Inline sır boşsa sırrın okunacağı dosya yolu |
| `BANK_GARANTI_BASE_URL` | Evet | — | `https://` ile başlayan API temel adresi |
| `BANK_GARANTI_TOKEN_URL` | Hayır | `https://apis.garantibbva.com.tr/auth/oauth/v2/token` | `https://` ile başlayan OAuth token ucu |
| `BANK_GARANTI_REDIRECT_URI` | Hayır | — | Doluysa token isteğine `redirect_uri` olarak eklenir |
| `BANK_GARANTI_SCOPE` | Hayır | `""` | Doluysa token isteğine `scope` olarak eklenir |
| `BANK_GARANTI_CONSENT_ID` | Canlı API çağrılarında | `""` | Hesap/işlem isteklerinde gönderilen consent kimliği; boşsa canlı veri çağrısı ağa çıkmadan `ConfigurationError` verir |

`ENABLE_MOCK_BANKS=false` iken `BANK_GARANTI_CLIENT_ID` veya `BANK_GARANTI_CLIENT_SECRET` boşsa sunucu başlangıçta `ConfigurationError` ile durur; sessizce mock moda geçmez.

**Sır dosyası:** `BANK_GARANTI_CLIENT_SECRET_FILE`, sırrı ortam değişkeninde tutmak yerine dosyadan yüklemek için kullanılabilir. Dosya yolunu repo dışındaki bir secret mount'una (örneğin `/run/secrets/bank-garanti-client-secret`) yönlendirin; secret dosyasını depoya eklemeyin. Dolu bir `BANK_GARANTI_CLIENT_SECRET` inline değeri dosyadaki değere önceliklidir.

Şablon için [.env.example](./.env.example) dosyasına bakın. Gerçek secret değerlerini bu şablona veya repoya koymayın.

## MCP araçları

Tüm araçlar salt-okunurdur. Başarılı yanıtlar `{ correlationId, data }`, hatalar `{ error, correlationId }` zarfıyla döner ve veri serileştirilmeden önce maskelenir (IBAN alanları `TR12****...5678` biçimindedir).

| Araç | Girdi | `data` |
| :--- | :--- | :--- |
| `banking_check_health` | `{}` | `{ status, providerId, latencyMs, checkedAt, mode, message? }` |
| `banking_list_accounts` | `{}` | Hesap listesi |
| `banking_get_account_details` | `{ accountId }` | Tek hesap |
| `banking_get_account_balance` | `{ accountId }` | `{ amount, currency }` |
| `banking_get_transactions` | `{ accountId, startDate?, endDate?, limit? (1–100, varsayılan 20), offset? (varsayılan 0) }` | İşlem listesi |

- `accountId`: 2–64 karakter, `[a-zA-Z0-9_-]`. Canlı Garanti modunda 64 karakterlik opak SHA-256 kimliktir (IBAN içermez).
- `startDate` / `endDate`: ISO 8601 tarih-saat (ofsetli). Canlı modda tarih verilmezse son 7 gün (UTC+3) sorgulanır; pencere en fazla 30 gün, `offset + limit` en fazla 500 olabilir.
- `currency` değeri `TRY`, `USD`, `EUR`, `GBP` veya bankanın para birimi göndermediği kayıtlar için `UNKNOWN` olabilir.
- Banka kaynaklı serbest metin alanları (ör. işlem açıklaması) güvenilmeyen veridir; araç açıklamaları da bunu belirtir.

### Örnek MCP istemci yapılandırması (stdio)

```json
{
  "mcpServers": {
    "turkish-bank-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/turkish-bank-mcp/dist/index.js"],
      "env": {
        "NODE_ENV": "production",
        "LOG_LEVEL": "info",
        "ACTIVE_BANK_PROVIDER": "garanti",
        "CIRCUIT_BREAKER_FAILURE_THRESHOLD": "5",
        "CIRCUIT_BREAKER_RESET_TIMEOUT_MS": "30000",
        "API_REQUEST_TIMEOUT_MS": "10000",
        "ENABLE_MOCK_BANKS": "true",
        "BANK_GARANTI_BASE_URL": "https://apis.garantibbva.com.tr"
      }
    }
  }
}
```

Sunucu ayrıca çalışma dizinindeki `.env` dosyasını da yükler; istemci yapılandırmasında açıkça verilen değerler önceliklidir.

## Sağlayıcı durumu ve doğrulama

| Sağlayıcı | Durum | Kapsam | Doğrulama |
| :--- | :--- | :--- | :--- |
| Garanti BBVA EBS | Aktif (v1.0.0) | Salt-okunur Account Information ve Transactions; yalnızca iki resmi `POST` yolu allowlist'te | Resmi OpenAPI örnek yanıtlarıyla birim testleri, fail-closed transport testleri (`redirect: 'manual'`, allowlist, hata zarfları) ve mock modda uçtan uca MCP stdio smoke testi |
| Diğer bankalar | Uygulanmadı | — | Mimari `OAuthBankAdapterBase` + `BankAdapterRegistry` ile genişletmeye hazırdır, ancak v1.0.0'da başka adaptör yoktur |

**Canlı mod notu:** Canlı Garanti OAuth token ucuna yapılan manuel denemelerde `301` yönlendirmesi gözlendi; adaptör yönlendirmeyi takip etmeden `BankRedirectError` ile reddetti. Bu nedenle başarılı bir canlı token alımı ve gerçek consent ile canlı hesap/işlem çağrıları doğrulanmamıştır; v1.0.0 doğrulaması mock ve resmi fixture odaklıdır. Consent alma akışı projede uygulanmamıştır, `consentId` dışarıdan sağlanır.

## Atıf ve lisans

Bu proje `OnurByte/TurkishBankMCP` çalışmasından türetilmiştir; türetme atfı korunur. Lisans koşulları için [LICENSE](./LICENSE) dosyasına bakın.
