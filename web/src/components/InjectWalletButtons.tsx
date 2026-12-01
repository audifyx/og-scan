/**
 * In-app wallet link button — the wallet half of sign-in.
 * Previously "Connect Phantom" / "Connect Jupiter". Now one button, one wallet.
 */
import { useState } from "react";
import { Loader2, Wallet } from "lucide-react";
import { toast } from "sonner";
import { useOrbitxBilling } from "@/tokenomics/useOrbitxBilling";
import { getBillingAuthCode } from "@/tokenomics/auth";
import { signInWithDeskWallet } from "@/lib/walletAuth";
import { supabase } from "@/lib/supabase";
import "@/pages/auth.css";

export function shortAddr(a: string, n = 4): string {
  return a.length > n * 2 ? `${a.slice(0, n)}…${a.slice(-n)}` : a;
}

export function InjectWalletButtons({
  onSignedIn,
  disabled,
}: {
  onSignedIn?: (isNew: boolean) => void;
  disabled?: boolean;
}) {
  const billing = useOrbitxBilling();
  const [busy, setBusy] = useState(false);
  const linked = billing.ready && !!billing.wallet;

  const run = async () => {
    setBusy(true);
    try {
      const authCode = getBillingAuthCode();
      if (authCode) {
        // Linked in-app wallet: sign in with it directly (desk-signed SIWS).
        const { isNew } = await signInWithDeskWallet(authCode);
        onSignedIn?.(isNew);
        return;
      }
      // No link yet: linking needs a platform session first.
      const { data } = await supabase.auth.getSession();
      if (data.session) {
        billing.beginAuth();
        onSignedIn?.(false);
        return;
      }
      toast.error("Sign in with X or email first — then your in-app wallet links in one tap.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Wallet sign-in failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ox-auth-wallet">
      <button
        type="button"
        className="ox-auth-btn ox-auth-btn--blue"
        disabled={disabled || busy}
        onClick={() => void run()}
      >
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wallet className="h-4 w-4" />}
        {linked && billing.wallet ? `In-app wallet ${shortAddr(billing.wallet)}` : "Link in-app wallet"}
      </button>
      <p className="ox-auth-sub" style={{ margin: "12px 0 0" }}>
        {billing.error
          ? billing.error
          : "Your OrbitX in-app wallet — the only wallet across OrbitX. One link, then trades and burns are seamless with no popups."}
      </p>
    </div>
  );
}
