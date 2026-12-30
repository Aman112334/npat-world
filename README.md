# NPAT World — Global Multiplayer + Android APK Build Kit

This kit contains everything you need to deploy the global multiplayer server and compile a real Android `.apk`:

## 1. Deploy the Global Multiplayer Server (Free on Render or Railway)
1. Push this folder to a GitHub repository.
2. Create a new **Web Service** on Render (https://render.com) pointing to the `server/` directory.
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
3. You will get a live public `https://your-app.onrender.com` URL that handles global Quick Match and Private Room codes over Socket.IO.

## 2. Build the Android `.apk` (No Android Studio Needed!)
- **Option A — Automatic Cloud Build (GitHub Actions):**
  1. Push this repository to GitHub (`main` branch).
  2. Open the **Actions** tab → click **Build NPAT World Android APK**.
  3. Download **NPAT-World-APK** (`app-debug.apk`) and install it on your Android phone.
- **Option B — Local Build (Android Studio):**
  ```bash
  cd mobile
  npm install
  npx cap add android
  npx cap sync android
  npx cap open android
  ```
  Then select **Build → Build Bundle(s) / APK(s) → Build APK(s)**.
