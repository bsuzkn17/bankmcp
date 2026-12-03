# Banking MCP Gateway — Mimari Doküman (v1.0.0)

**Sınıf:** Account Information Service Provider (AISP) Entegrasyon Katmanı  
**Durum:** Referans Mimari / Öğrenme Amaçlı Prototip — v1.0.0

## 1. Yönetici Özeti & Mimari Kapsam
Banking MCP Gateway, bir büyük dil modeli (LLM) ajanının, Açık Bankacılık (Open Banking) API'leri üzerinden hesap ve işlem verisine AISP (Account Information Service Provider) rolüyle erişmesini sağlayan bir entegrasyon katmanıdır. Mimari, Least Privilege (En Az Yetki) prensibi doğrultusunda tasarlanmıştır: sistem yalnızca bilgi okuma (query/reporting) işlevi görür; PISP (Payment Initiation Service Provider) kapsamına giren fonksiyonlar (transfer, ödeme başlatma, kart yönetimi) mimari sınırların dışında tutulmuştur.

Bu kapsam daraltması, saldırı yüzeyini (attack surface) azaltan bir tasarım tercihidir ve kod seviyesinde statik olarak doğrulanabilir durumdadır (`AdapterCapabilities` tipinde `supportsPayments`, `supportsTransfers` ve `supportsCardManagement` alanları `readonly false` literal tipindedir; bkz. Bölüm 6).

**Aktif sağlayıcı:** Garanti BBVA EBS (`src/infrastructure/adapters/garanti.adapter.ts`). Mimari çok-bankalı olacak şekilde tasarlanmış olsa da (bkz. Bölüm 4), v1.0.0 kapsamında kayıtlı ve uygulanmış tek sağlayıcı Garanti BBVA'dır.

### Tasarım Hedefleri
| Hedef | Yaklaşım |
| :--- | :--- |
| Katmanlı sorumluluk ayrımı | Clean Architecture / Domain-Driven Design |
| Yatay ölçeklenebilirlik (çoklu banka) | Adapter + Registry (Open/Closed Principle) |
| Veri gizliliği | Merkezi maskeleme katmanı, PCI-DSS maskeleme ilkeleriyle hizalı, PII alanlarının kaynağında düşürülmesi |
| Operasyonel dayanıklılık | Retry, timeout, circuit breaker; deterministik hatalarda fail-fast |
| İzlenebilirlik | Correlation ID tabanlı structured logging, audit trail |
| Girdi bütünlüğü | Şema tabanlı doğrulama (Zod), OWASP API Security ilkeleriyle hizalı |

### Referans ve Özgünlük Notu
Açık bankacılık entegrasyon domain pratikleri (Türk bankaları için OAuth 2.0 `client_credentials` akışı, hesap/hareket sorgulama ürün modeli) incelenerek; katmanlı mimari (Clean Architecture), Adapter/Registry örüntüleri, merkezi güvenlik ve dayanıklılık katmanları bu dokümanda enterprise ölçekte sıfırdan kurgulanmıştır. Kod organizasyonu, isimlendirme ve modül sınırları bağımsız mimari kararlardır.

## 2. Clean Architecture Katman Hiyerarşisi
- `src/domain/` (Katman 1 — Core Domain)
  - `models.ts` — `BankAccount`, `BankTransaction`, `Money`, `CurrencyCode` (`TRY | USD | EUR | GBP | UNKNOWN`), `TransactionFilter` (`startDate` / `endDate` opsiyonel), `AdapterCapabilities`
  - `errors.ts` — `DomainError` tabanı; `ConfigurationError`, `ValidationError`, `BankAdapterError`, `BankSchemaMismatchError`, `BankRedirectError`, `RateLimitError`, `CircuitOpenError`
- `src/application/` (Katman 2 — Application / Use Case)
  - `bank-adapter.port.ts` — `IBankAdapter` port'u ve `AdapterHealthStatus`
  - `bank-adapter.factory.ts` — `BankAdapterRegistry`
- `src/infrastructure/` (Katman 3 — Infrastructure)
  - `adapters/oauth-bank-adapter.base.ts` — OAuth token yaşam döngüsü, güvenli transport, hata dönüşümü, health check
  - `adapters/garanti.adapter.ts` — Garanti BBVA EBS normalizasyonu ve mock veri
  - `security/sanitizer.ts` — PII/secret maskeleme, güvenilmeyen metin nötralizasyonu
  - `observability/logger.ts` — `stderr` üzerinde structured JSON log ve audit trail
  - `resilience.ts` — retry, timeout, circuit breaker, non-retryable sınıflandırma
- `src/config/env.schema.ts` — Konfigürasyon doğrulama (Zod, `.strict()`)
- `src/presentation/mcp/tool-registry.ts` (Katman 4 — Presentation / MCP Protocol)
- `src/index.ts` — Composition Root (stdio transport)

### Bağımlılık Yönü (Dependency Inversion Principle)
- Presentation -> Application -> Domain
- Infrastructure -> Application (port'ları implemente eder)

`domain/` katmanı hiçbir üst katmana veya dış kütüphaneye (HTTP istemcisi, MCP SDK, ortam değişkeni) bağımlı değildir.

## 3. Garanti BBVA EBS Adaptör Akışı

### 3.1 OAuth Token Modeli
- OAuth 2.0 `client_credentials` akışı; `client_id`, `client_secret` ve yapılandırılmışsa `redirect_uri` / `scope` form gövdesiyle token ucuna `POST` edilir.
- Garanti adaptörü `singleUseToken: true` ile çalışır: token önbelleğe alınmaz, her banka API isteği için yeni token alınır. API `401` döndürürse istek tek bir kez yeni token ile tekrarlanır.
- Canlı modda `clientId` / `clientSecret` boşsa hem `parseEnv` hem adaptör constructor'ı `ConfigurationError` fırlatır (sessizce mock moda düşülmez).

### 3.2 Transport Güvenliği
- Tüm `fetch` çağrıları (token, API, health probe) `redirect: 'manual'` ile yapılır; yönlendirmeler hiçbir zaman takip edilmez.
- `3xx` yanıtlarında gövde okunmadan `cancel()` edilir ve `BankRedirectError` fırlatılır. Hata yalnızca `locationHost` bilgisini taşır; `Location` path/query değeri ve gövde loglanmaz. Bu hata non-retryable'dır ve circuit breaker sayacına yazılmaz.
- `requestReadOnlyPost`, yalnızca resmi iki OpenAPI yoluna kilitli bir allowlist ile çalışır:
  - `/balancesandmovements/accountinformation/account/v1/`
  - `/balancesandmovements/accountinformation/transaction/v1/gettransactions`
- Allowlist dışı yollar, mutlak/protokol-göreli URL'ler, `?` / `#` / `\` içeren yollar, `.` / `..` (URL-encoded dahil) segmentleri ve `transfer|payment|wire|send|card-mutation` anahtar kelimeleri token alınmadan `BANK_ENDPOINT_NOT_ALLOWED` ile reddedilir.
- Her istek `withTimeout` + `AbortController` ile zaman aşımına tabidir.

### 3.3 Opak `accountId` ve Hesap Çözümleme
- Hesap kimliği IBAN'dan türetilmez: `accountId = sha256("garanti-ebs:v1:${unitNum}:${accountNum}")` (64 karakter hex). Kimlik, adaptör yeniden başlatılsa da deterministiktir.
- `accountId → { unitNum, accountNum }` eşlemesi bellekteki `#accountLocatorMap` içinde tutulur:
  - **Sıcak cache:** doğrudan hedef `POST` (1 token).
  - **Soğuk başlangıç:** hesap listesi yeniden çekilir + hedef `POST` (2 token).
  - `0` eşleşme → `BANK_ACCOUNT_NOT_FOUND`, `>1` eşleşme → `BANK_ACCOUNT_AMBIGUOUS` (ikisi de non-retryable).
- İstek gövdelerinde `IBAN` gönderilmez; yalnızca `{ consentId, unitNum, accountNum }` ve işlem ucunda tarih alanları gönderilir.
- `consentId` dışarıdan `BANK_GARANTI_CONSENT_ID` ile sağlanır; canlı istekte boşsa token alınmadan `ConfigurationError` fırlatılır. Consent alma (rıza) akışı bu projede uygulanmamıştır.

### 3.4 Çift Hata Zarfı ve Deterministik `reasonCode`
- Başarı yalnızca `result.returnCode === 200` ve `result.reasonCode` / `ReasonCode === 1` ise kabul edilir; HTTP 200 içinde dönen servis hataları da yakalanır.
- Gateway zarfı (`{ code, info }`) ve Servis zarfı (`{ returnCode, reasonCode, messageText }`) allowlist'li `providerError` özetine dönüştürülür; beklenmeyen şema `BankSchemaMismatchError` üretir.
- `reasonCode` kümesi `2, 3, 4, 5, 6, 13, 18, 21, 30` deterministik kabul edilir: tekrar denenmez ve circuit breaker'ı açmaz.

### 3.5 İşlem (Transactions) Akışı
```mermaid
sequenceDiagram
    participant Tool as MCP Tool
    participant Adapter as GarantiBankAdapter
    participant OAuth as Token Endpoint
    participant EBS as Garanti EBS API
    Tool->>Adapter: getTransactions(filter)
    Adapter->>Adapter: UTC+3 pencere, offset+limit, consentId doğrulama (0 fetch)
    alt soğuk cache
        Adapter->>OAuth: POST token (redirect manual)
        Adapter->>EBS: POST account/v1 (consentId)
    end
    Adapter->>OAuth: POST token (redirect manual)
    Adapter->>EBS: POST gettransactions (consentId, unitNum, accountNum, startDate, endDate)
    EBS-->>Adapter: result + transactions
    Adapter->>Adapter: zarf kontrolü, normalizasyon, PII düşürme, slice(offset, offset+limit)
    Adapter-->>Tool: BankTransaction[]
```
- **Tarih penceresi (yalnızca canlı mod):** Gün hesapları sunucu saat diliminden bağımsız olarak sabit UTC+3 (`Europe/Istanbul`) ile yapılır ve banka ucuna `YYYY-MM-DD` gönderilir.
  - Tarih yoksa: `endDate = bugün (UTC+3)`, `startDate = endDate − 7 gün`.
  - Yalnız `endDate`: `startDate = endDate − 7 gün`. Yalnız `startDate`: en fazla 7 gün, bugünü aşmayacak şekilde tamamlanır.
  - `startDate > endDate`, geçersiz tarih veya 30 günden uzun pencere → `ValidationError`.
- **Sayfalama:** `offset + limit > 500` → `ValidationError`. MCP `inputSchema` değişmeden (limit `1–100`) uygulanır; dönen liste `slice(offset, offset + limit)` ile deterministik dilimlenir.
- Tüm doğrulamalar token alınmadan önce yapılır (`0` `fetch`) ve non-retryable'dır.
- **Normalizasyon:** `currencyCode` `"TL"` → `"TRY"`, `null` / boş / tanınmayan → `"UNKNOWN"`; `txnCreditDebitIndicator` `"A"` → `INBOUND`, `"B"` → `OUTBOUND` (diğerleri `BankSchemaMismatchError`); `amount` sonlu ve negatif olmayan sayı olmalıdır; ID önceliği `transactionInstanceId` → `transactionReferenceId` → deterministik SHA-256; `explanation` boş/`null` ise `""`; `transactions: []` geçerli boş listedir.
- Mock modda (`ENABLE_MOCK_BANKS=true`) UTC+3 / 30 gün / 500 kuralları uygulanmaz; yerleşik örnek veriler verilen tarih aralığına göre filtrelenir.

### 3.6 Health Check
- Mock modda ağ çağrısı yapılmadan `HEALTHY` döner.
- Canlı modda `probeTokenEndpoint` kullanılır: token ucuna tek seferlik, önbelleksiz, `redirect: 'manual'` bir istek yapılır; hesap/işlem verisi çekilmez ve `consentId` gerekmez. Başarılı token yanıtında `HEALTHY`; yönlendirme, `4xx`, ağ hatası veya zaman aşımında istisna fırlatılmadan sabit güvenli mesajla (`Bank provider health check failed.`) `UNREACHABLE` döner.

## 4. Genişletilebilirlik Modeli (Extensibility & Open/Closed Principle)
Yeni bir banka entegrasyonu, mevcut iş mantığı dosyaları değiştirilmeden eklenir:
1. `OAuthBankAdapterBase` sınıfını extend eden yeni bir adaptör sınıfı oluşturulur (`src/infrastructure/adapters/<banka>.adapter.ts`).
2. Bankaya özgü normalizasyon (`fetchAccountsFromApi`, `fetchAccountDetailsFromApi`, `fetchAccountBalanceFromApi`, `fetchTransactionsFromApi`, `pingApi`) implemente edilir.
3. Adaptör, bir `register<Banka>Adapter` fonksiyonu üzerinden `BankAdapterRegistry.register(...)` ile kaydedilir.
4. Composition root (`index.ts`) içine kayıt çağrısı eklenir; aktif sağlayıcı `ACTIVE_BANK_PROVIDER` ile seçilir. Kayıtlı olmayan bir sağlayıcı başlangıçta `ConfigurationError` üretir.

## 5. Güvenlik ve Gizlilik Sınırları
- **PII / secret maskeleme (`sanitizer.ts`):**
  - Anahtar adı normalize edilerek (küçük harf, `_`/`-` kaldırılarak) ve token'lara ayrılarak sınıflandırılır: isim/adres alanları `[REDACTED]`, IBAN alanları `maskIban`, müşteri no / VKN / TCKN alanları `maskTckn`, kart alanları `maskCardNumber`; `token`, `secret`, `password`, `authorization`, `apikey` içeren anahtarlar tamamen redakte edilir.
  - Serbest metinde Bearer token, JWT ve IBAN maskelenir; kart numarası yalnızca 13–19 hane ve Luhn kontrolünü (`isLuhnValid`) geçiyorsa maskelenir (uzun işlem referansları bozulmaz).
- **Sağlayıcı hata allowlist'i:** Hata gövdesinden yalnızca `code`, `info`, `returnCode`, `reasonCode`, `messageText`, `error`, `error_description` alanları alınır; gövde 8 KB ile sınırlanır, metinler kısaltılır ve `clientId`, `clientSecret`, `consentId`, aktif token ile etiketli sır kalıpları `[REDACTED]` ile değiştirilir.
- **Güvenilmeyen metin (`sanitizeUntrustedText`):** Banka kaynaklı serbest metinlerden kontrol, zero-width ve bidi override/isolate karakterleri temizlenir, boşluklar sadeleştirilir ve uzunluk sınırlanır. Araç açıklamaları da LLM'e bu alanların güvenilmeyen veri olduğunu bildirir. Bu katman saldırı yüzeyini azaltır; tek başına prompt injection'a karşı garanti değildir.
- **Kaynağında veri düşürme:** İşlem kayıtlarındaki `enrichmentInformation` dizisinin tamamı ve `customerNum`, `customerName`, `VKN`, `TCKN`, `corrVKN`, `corrTCKN`, `corrCustomerNum`, `IBAN` alanları domain modeline hiç aktarılmaz.
- **Çıktı kanalı ayrımı:** `stdout` yalnızca MCP JSON-RPC çerçevelerine ayrılmıştır. Tüm loglar ve audit olayları `sanitizeData` / `sanitizeText` uygulanmış tek satırlık JSON olarak `stderr`'e yazılır.
- **Araç zarfları:** Başarılı yanıtlar `{ correlationId, data }`, hatalar `{ error, correlationId }` biçimindedir; her iki durumda da veri serileştirilmeden önce `sanitizeData` uygulanır. Girdiler `.strict()` Zod şemalarıyla doğrulanır.

## 6. Güvenlik, Risk & Dayanıklılık Matrisi
| Mekanizma | İlgili Modül | Hizalı Olduğu İlke / Standart |
| :--- | :--- | :--- |
| Salt-okunur sınır (Read-Only Boundary) | `AdapterCapabilities`, POST allowlist | Least Privilege, PSD2 AISP/PISP rol ayrımı |
| PII / Secret Masking (IBAN, kart no, TCKN/VKN, token) | `infrastructure/security/sanitizer.ts` | PCI-DSS veri maskeleme ilkeleri, Data Minimization |
| Kaynağında PII düşürme | `garanti.adapter.ts` normalizasyonu | Data Minimization |
| Yönlendirme takip etmeme (`redirect: 'manual'`) | `oauth-bank-adapter.base.ts` | OWASP API Security (SSRF / credential exposure önleme) |
| Girdi şema doğrulama | `presentation/mcp/tool-registry.ts`, `config/env.schema.ts` | OWASP API Security Top 10 (API8, API3) |
| Token yaşam döngüsü yönetimi | `oauth-bank-adapter.base.ts` | OWASP API Security (Credential Exposure önleme) |
| Correlation ID + Structured Logging | `infrastructure/observability/logger.ts` | Audit Trail / İzlenebilirlik gereksinimleri |
| Audit Event Kaydı (tool, outcome, duration) | `logger.ts` — `audit()` metodu | Operasyonel Risk Kontrolü |
| Circuit Breaker + Retry + Timeout | `infrastructure/resilience.ts` | Operasyonel Dayanıklılık, SLO Koruması |
| Deterministik hatalarda fail-fast | `resilience.ts`, `ValidationError`, `reasonCode` kümesi | Gereksiz yük ve kilitlenme riskinin azaltılması |
| Erken konfigürasyon doğrulama (fail-fast) | `config/env.schema.ts` | Operasyonel Risk Azaltımı |

**Dayanıklılık ayrıntıları:** `withRetry` en fazla 2 tekrar yapar (üstel bekleme + jitter, `Retry-After` en fazla 10 sn). Circuit breaker yalnızca transport hatası, `429` ve `5xx` yanıtlarını sayar; `BankRedirectError`, `ValidationError`, `ConfigurationError`, `BankSchemaMismatchError`, hesap çözümleme hataları ve deterministik `reasonCode` değerleri tekrar denenmez ve sayaca yazılmaz.

## 7. Doğrulama Matrisi
| Bileşen | Doğrulama yöntemi | Kaynak |
| :--- | :--- | :--- |
| Account Information POST normalizasyonu, bakiye tipi önceliği | Resmi Garanti OpenAPI örnek yanıtı (`getaccountinformation.sample.json`) + birim test | `tests/garanti-c2a.spec.ts` |
| Transactions POST normalizasyonu, `UNKNOWN` para birimi, ID önceliği, PII düşürme | Resmi Garanti OpenAPI örnek yanıtı (`gettransactions.sample.json`) + birim test | `tests/garanti-c2b.spec.ts` |
| Opak `accountId`, sıcak/soğuk cache, `0` / `>1` eşleşme | Birim test (mock `fetch`) | `tests/garanti-c2a.spec.ts`, `tests/garanti-c2b.spec.ts` |
| Çift hata zarfı, `reasonCode` `4, 5, 13, 18, 21, 30` | Birim test (HTTP 200 / 400 / 500 zarfları) | `tests/garanti-c2a.spec.ts`, `tests/garanti-c2b.spec.ts` |
| UTC+3 pencere, 7/30 gün, `offset + limit <= 500` | Birim test (sahte saat, `0` `fetch` doğrulaması) | `tests/garanti-c2b.spec.ts` |
| `redirect: 'manual'`, `BankRedirectError`, POST allowlist | Birim test | `tests/transport-c1.spec.ts` |
| OAuth token, retry, timeout, circuit breaker | Birim test | `tests/oauth-resilience.spec.ts`, `tests/gateway.spec.ts` |
| PII maskeleme, provider error allowlist, araç adları ve `inputSchema` sabitliği | Birim test | `tests/security-b2.spec.ts` |
| Token-probe `checkHealth()` (`200`, `301`, `401`, ağ hatası, mock) | Birim test (mock `fetch`) | `tests/garanti-c2b.spec.ts` |
| `.env.example` şablonu ve secret dosyası desteği | Birim test | `tests/env-example.spec.ts` |
| Derlenmiş sunucu, gerçek JSON-RPC stdio akışı, 5 araç, `stdout`/`stderr` ayrımı, temiz kapanış | Mock modda uçtan uca smoke testi (`npm run test:smoke`) | `tests/mcp-stdio.smoke.ts` |
| Canlı OAuth token ucu | Manuel T0–T3 gözlemi: token ucu `301` yönlendirmesi döndürdü ve adaptör bunu `BankRedirectError` ile fail-closed yakaladı. Otomatik/CI ile tekrarlanmaz. | — |

> **Doğrulanmamış alanlar:** Başarılı bir canlı token alımı ve gerçek consent ile canlı hesap/işlem çağrıları v1.0.0 kapsamında doğrulanmamıştır. Canlı davranışa ilişkin tüm iddialar resmi örnek yanıtlar ve mock `fetch` ile yapılan birim testlerine dayanır.

## 8. Uygunluk Notu (Disclaimer)
Bu doküman, bir referans mimariyi ve tasarım kararlarının gerekçelerini açıklar. Burada atıfta bulunulan standartlar (PSD2, PCI-DSS, OWASP API Security) tasarım kararlarını yönlendiren referans çerçeveler olarak kullanılmıştır; projenin bu standartlara uyumlu veya sertifikalı olduğu iddia edilmez.
