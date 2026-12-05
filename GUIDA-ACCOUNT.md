# Attivare "Account e sincronizzazione"

Serve una volta sola, circa 10 minuti, **dal computer**, con **l'account Google del titolare**
(i dati dei clienti resteranno suoi). È gratis: non serve inserire carte di credito.
Se a un certo punto la console propone un piano a pagamento ("Blaze") o una prova gratuita, **non accettare**: il piano gratuito ("Spark") basta.

## 1. Creare il progetto
1. Apri **console.firebase.google.com** ed entra con l'account Google del titolare.
2. Tocca **Crea un progetto** (o "Inizia con un progetto Firebase").
3. Nome: `idraulico-app` → Continua.
4. Gemini e **Google Analytics: disattivali** (non servono) → **Crea progetto** → Continua.

## 2. Accesso con email e con Google
1. Nel menu a sinistra: **Crea (Build) → Authentication → Inizia**.
2. Scheda **Metodo di accesso**:
   - **Email/password** → attiva **solo il primo interruttore** (non "Link via email") → Salva.
   - **Aggiungi un nuovo provider → Google** → Attiva → scegli l'email di assistenza (la sua) → Salva.
3. Scheda **Impostazioni → Domini autorizzati → Aggiungi dominio** e scrivi:
   `parisottotanara-dev.github.io` → Aggiungi.

## 3. Il database
1. Menu a sinistra: **Crea (Build) → Firestore Database → Crea database**.
2. Se chiede l'edizione, lascia **Standard**.
3. Posizione: **eur3 (Europe)**. Attenzione: non si può cambiare dopo.
4. Scegli **Avvia in modalità di produzione** → Crea.
5. Apri la scheda **Regole**, cancella tutto e incolla esattamente questo, poi **Pubblica**:

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{uid}/{document=**} {
      allow read, write: if request.auth != null && request.auth.uid == uid;
    }
  }
}
```
Vuol dire: ognuno legge e scrive solo i propri dati, nessun altro può vederli.

## 4. Collegare l'app
1. In alto a sinistra, ingranaggio ⚙️ → **Impostazioni progetto**.
2. In fondo, **Le tue app** → tocca l'icona **`</>`** (Web).
3. Nome: `Idraulico` → **non** spuntare Firebase Hosting → **Registra app**.
4. Compare un riquadro con `const firebaseConfig = { apiKey: ..., authDomain: ..., projectId: ..., ... }`.
   **Copia quel riquadro e mandalo** (non è segreto: dice solo all'app quale progetto usare).
   Va inserito nel file `firebase-config.js` al posto di `null`:
   ```js
   window.FB_CONFIG = { apiKey: "...", authDomain: "...", projectId: "...", storageBucket: "...", messagingSenderId: "...", appId: "..." };
   ```
   Poi si aumenta il numero di versione (vedi AGGIORNARE.md) e l'app si aggiorna da sola sui telefoni.

## 5. Primo accesso
1. Sull'iPhone: **Riepilogo → Account e sincronizzazione → Accedi con Google** (oppure "Accedi con email" → "Crea un nuovo account").
2. Sugli altri dispositivi: stesso account → **Entra**. I dati arrivano da soli.

## 6. Facoltativo, ma consigliato: niente account estranei
Quando il titolare ha già creato il suo account:
**Authentication → Impostazioni → Azioni utente** → togli la spunta a **"Attiva creazione (registrazione)"** → Salva.
Così nessun altro può creare account sul suo progetto (lui continua a entrare normalmente).

## Se qualcosa non va
- *"Questo indirizzo dell'app non è autorizzato"* → manca il passo 2.3 (dominio autorizzato).
- *"Questo tipo di accesso non è attivo"* → manca il passo 2.2.
- *"Il servizio online ha rifiutato i dati"* → le regole del passo 3.5 non sono pubblicate.
- "Accedi con Google" non si apre dall'app sulla schermata Home → usare "Accedi con email".
