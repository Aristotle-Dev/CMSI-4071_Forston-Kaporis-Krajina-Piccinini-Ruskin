
import { useState } from "react";
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
} from "firebase/auth";
import { api } from "./api";
import { auth } from "./firebase";
import ResetPassword from "./ResetPassword";

const ERROR_MESSAGES = {
  "auth/invalid-credential": "Wrong email or password.",
  "auth/invalid-email": "Enter a valid email address.",
  "auth/email-already-in-use": "That email already has an account. Sign in instead.",
  "auth/weak-password": "Use a password with at least 6 characters.",
  "auth/too-many-requests": "Too many attempts. Wait a bit and try again.",
  "auth/network-request-failed": "Couldn't connect. Check your internet connection.",
  "auth/operation-not-allowed":
    "Email/password sign-in is turned off. Enable it in the Firebase console under Authentication.",
};

function SignIn() {
  const [isNewUser, setIsNewUser] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [showResetPassword, setShowResetPassword] = useState(false);

  async function handleSubmit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");

    try {
      // App switches to the workspace once Firebase reports the new user.
      const authenticate = isNewUser
        ? createUserWithEmailAndPassword
        : signInWithEmailAndPassword;
      await authenticate(auth, email.trim(), password);
    } catch (err) {
      setError(
        ERROR_MESSAGES[err.code] || `Couldn't sign in (${err.code || err.message}).`
      );
      setBusy(false);
      return;
    }

    // Creates the profile on first sign-in. If it fails, the next one retries.
    api("POST", "/users/login").catch((err) =>
      console.error("Couldn't sync user profile:", err)
    );
  }

  if (showResetPassword) {
    return <ResetPassword onBack={() => setShowResetPassword(false)} />;
  }

  return (
    <main className="signin-page">
      <form className="content-card signin-card" onSubmit={handleSubmit}>
        <h1 className="logo">Gather<span>.</span></h1>
        <h2>{isNewUser ? "Create your account" : "Sign in"}</h2>

        <label htmlFor="email">Email</label>
        <input
          id="email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          required
        />

        <label htmlFor="password">Password</label>
        <input
          id="password"
          type="password"
          autoComplete={isNewUser ? "new-password" : "current-password"}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
        />

        {error && <p className="notice error" role="alert">{error}</p>}

        <button
          type="button"
          className="text-button"
          onClick={() => setShowResetPassword(true)}
        >
          Forgot password?
        </button>
        <button className="add-button" type="submit" disabled={busy}>
          {busy ? "Please wait…" : isNewUser ? "Create account" : "Sign in"}
        </button>
        <button
          className="text-button"
          type="button"
          onClick={() => {
            setIsNewUser((current) => !current);
            setError("");
          }}
        >
          {isNewUser
            ? "Already have an account? Sign in"
            : "New to Gather? Create an account"}
        </button>
      </form>
    </main>
  );
}

export default SignIn;
