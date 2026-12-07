import { useState } from "react";
import { sendPasswordResetEmail } from "firebase/auth";
import { auth } from "./firebase";

const confirmation =
  "If an account exists for that email, you’ll receive a password reset link. Check your inbox and spam folder.";

export default function ResetPassword({ onBack }) {
  const [email, setEmail] = useState("");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(event) {
    event.preventDefault();
    setSending(true);
    setError("");

    try {
      await sendPasswordResetEmail(auth, email.trim());
      setSent(true);
    } catch (err) {
      if (err.code === "auth/user-not-found") {
        setSent(true);
      } else {
        setError("We couldn’t send a reset link right now. Please try again.");
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <main className="signin-page">
      <section>
        <h1>Reset your password</h1>

        {sent ? (
          <p role="status">{confirmation}</p>
        ) : (
          <form onSubmit={handleSubmit}>
            <p>Enter the email address you use for Gather.</p>

            <label htmlFor="reset-email">Email address</label>
            <input
              id="reset-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
            />

            {error && <p role="alert">{error}</p>}

            <button type="submit" disabled={sending}>
              {sending ? "Sending…" : "Send reset link"}
            </button>
          </form>
        )}

        <button type="button" onClick={onBack}>
          Back to sign in or sign up
        </button>
      </section>
    </main>
  );
}