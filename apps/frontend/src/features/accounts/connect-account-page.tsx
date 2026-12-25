import { useNavigate } from "react-router";
import { CredentialsForm, CredentialsGuide } from "./credentials-form";

/** Connect a Polymarket account: fill in, test step by step, save. */
export function ConnectAccountPage() {
  const navigate = useNavigate();
  return (
    <div className="mx-auto grid w-full max-w-[1080px] gap-4">
      <CredentialsGuide />
      <CredentialsForm
        onSaved={(a) => void navigate(`/accounts/${a.id}`, { replace: true })}
        onCancel={() => void navigate("/accounts")}
      />
    </div>
  );
}
