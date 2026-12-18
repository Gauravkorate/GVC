# GirlVcallAI — Chrome-Installable Random Video Call PWA

GirlVcallAI is a **Progressive Web App (PWA)** designed to be downloaded and installed directly from **Google Chrome** (Android & Desktop) without using the Google Play Store.

## Key Features

- **Direct Chrome App Download (PWA)**: Full `manifest.webmanifest`, offline-capable `sw.js`, 192×192 and 512×512 app icons, and a 1-tap **Install App** button (`beforeinstallprompt` + Chrome install guide).
- **Mobile OTP + Password Auth**: Sign Up requires Full Name, 6-digit SMS OTP verified Mobile Number, Password, Gender, 18+ confirmation, and explicit agreement to the detailed Terms & Conditions (`/terms`).
- **₹99 Access Gate**: Supports self-hosted **UPI Gateway** (`mynkdev-21/upi-gateway` with QR + UPI App intent + `X-Signature` webhooks), **Razorpay**, or local **Sandbox Demo Mode**.
- **Live 1-on-1 Random Video Calling**: Real-time WebSocket matchmaking + WebRTC peer-to-peer video/audio, front/back camera flip, mute/camera toggles, live text chat, 1-tap Report & Next, and a clear *"No users are online right now"* message if nobody else is online after waiting.
- **Private Daily Limit & 24-Hour Cooldown**: Strictly enforced on the backend server in SQLite (never exposed in the browser UI or API responses).

---

## Quick Start (Local Testing)

```bash
npm install
npm start
```

Open `http://localhost:3000` in **two separate Chrome windows** (e.g. one normal Chrome window + one Incognito window) to sign up two users, complete the ₹99 checkout, and test live random matching.

Run the automated backend & security test suite:

```bash
npm test
npm run audit
```

---

## Deploying to Production (No Domain Needed — Free HTTPS URL)

Chrome requires **HTTPS** for both the **Install App** prompt and mobile camera/microphone access (`getUserMedia`). You can deploy using the included [render.yaml](render.yaml) on **Render** (or **Railway**) and get a free `https://...` URL automatically without buying a domain:

1. Push this project folder to a **GitHub** repository (`.gitignore` already excludes `node_modules/`, `.env`, and `data/*.db*`):
   ```bash
   git init
   git add .
   git commit -m "Initial deploy of GirlVcallAI"
   git branch -M main
   git remote add origin https://github.com/<your-username>/<your-repo>.git
   git push -u origin main
   ```
2. On **Render** (`render.com`), click **New → Blueprint** (or **Web Service**), connect your GitHub repo, and Render will detect `render.yaml` (`npm install`, `npm start`, Node 22+, `/api/health`).
3. Once Render gives you your live URL (e.g. `https://girlvcallai.onrender.com`), set these environment variables in the Render **Environment** tab:
   - `APP_BASE_URL=https://girlvcallai.onrender.com`
   - `UPI_GATEWAY_URL=https://<your-upi-gateway-url>`
   - `UPI_GATEWAY_API_KEY=<your-live-key>`
   - `UPI_GATEWAY_API_SECRET=<your-live-secret>`
   - `UPI_GATEWAY_WEBHOOK_SECRET=<your-live-webhook-secret>`
   - *(Optional for live SMS OTP)* `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`
   - *(Optional for strict 4G/5G NATs)* `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL`
4. In your **UPI Gateway** dashboard:
   - Set **Webhook URL** to `https://girlvcallai.onrender.com/api/payments/webhook`
   - Add `girlvcallai.onrender.com` under **Settings → Allowed redirect domains**.

---

## How to Update Your Website After Deployment

Whenever you want to change text, UI, or features after the site is live:

1. Make your edits locally in `c:\Users\ASUS\Desktop\girlVcalllAi`.
2. Run tests locally to make sure nothing broke:
   ```bash
   npm test
   ```
3. Push the update to GitHub:
   ```bash
   git add .
   git commit -m "Describe your update"
   git push
   ```
4. Render/Railway automatically rebuilds and restarts your live website with zero manual file uploads. *(If you only changed environment variables like API keys, update them in the Render dashboard and click **Save Changes**.)*
