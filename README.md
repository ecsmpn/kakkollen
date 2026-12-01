# Kåkkollen mot Yggio

**Länk till appen:** https://ecsmpn.github.io/kakkollen/ (demodata direkt, logga in under Sensorer (Yggio) för live-data)

**Språk:** svenska, engelska och tyska. Välj i menyn (SV/EN/DE). Översättningarna ligger i `public/i18n.js`.

**Demovideo (1 min, med speaker):** [media/kakkollen-demo.mp4](media/kakkollen-demo.mp4)

Prototypen med riktig sensordata från Yggio. Två sätt att ansluta:

| Sätt | När | Inloggning |
|---|---|---|
| **Backend** (`server.js`) | Fungerar alltid, även om Yggio inte tillåter anrop från webbläsare (CORS) | Tjänstekonto i `.env`, aldrig i webbläsaren |
| **Direkt från webbläsaren** | Snabbt att testa, kräver att Yggio tillåter CORS från er adress | Användare och lösenord i appen, token bara i minnet |

Appen väljer själv: körs den via backend:en hämtar den data därifrån. Annars visar den demodata och ett inloggningsformulär under **Sensorer (Yggio)**.

## Kom igång

Kräver Node 18 eller senare. Inga paket att installera.

```bash
cp .env.example .env
```

Fyll i `YGGIO_URL`, `YGGIO_USERNAME` och `YGGIO_PASSWORD` i `.env`. Starta sedan:

```bash
npm start
```

Öppna http://127.0.0.1:8080. Utan Yggio-konto kan ni testa hela kedjan med simulerad Yggio:

```bash
npm run mock
```

## Koppla sensorer till komponenter

Kåkkollen kopplar en Yggio-nod till en komponent via nodens `contextMap`:

| Nyckel | Exempel | Betydelse |
|---|---|---|
| `komponent` | `C1` | Komponent-id i prototypen (C1 = tvättställsblandaren i lgh 1102) |
| `fastighet` | `Storgatan 12` | Valfri |
| `lgh` | `1102` | Valfri |
| `warn`, `crit` | `35`, `60` | Valfria gränser. Annars används standard per mätvärde |

Noder utan `contextMap.komponent` listas som "ej kopplade" i appen. Mätvärdet hämtas från första fältet som finns av `moisture`, `humidity`, `nightFlow`, `level`, `temperature`, antingen direkt på noden eller under `value`. Ändra listan `METRICS` i `server.js` om era sensorer använder andra fältnamn.

## Att stämma av mot er testmiljö

Sökvägarna är antaganden och går att ändra utan kodändring:

- `YGGIO_AUTH_PATH` (standard `/api/auth/local`): ska ta `{username, password}` och svara med `{token}`.
- `YGGIO_NODES_PATH` (standard `/api/iotnodes`): ska svara med en lista av noder.

Fungerar inte inloggningen, kontrollera sökvägarna i Yggios API-dokumentation för er instans. `GET /api/status` visar senaste fel och de senaste anropen.

## Begränsningar

- Historiken byggs upp från start och ligger i minnet. Den försvinner vid omstart.
- Ingen MQTT än. Data hämtas med REST var `POLL_SECONDS` sekund (standard 30).
- Backend:en lyssnar bara på `127.0.0.1`. Sätt `HOST=0.0.0.0` för att nå den från andra datorer i nätverket, men tänk på att den saknar egen inloggning.
