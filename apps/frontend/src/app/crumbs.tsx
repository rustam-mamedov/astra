import { useParams } from "react-router";
import { useAccountsById, useBotsById, useStrategiesById } from "@/hooks/queries";

/* Entity names in the top-bar breadcrumb. Fall back to nothing while loading. */

export function BotCrumb() {
  const { id = "" } = useParams();
  return <>{useBotsById().get(id)?.name ?? ""}</>;
}

export function AccountCrumb() {
  const { id = "" } = useParams();
  return <>{useAccountsById().get(id)?.name ?? ""}</>;
}

export function StrategyCrumb() {
  const { id = "" } = useParams();
  return <>{useStrategiesById().get(id)?.strategy.name ?? ""}</>;
}

export function NewBotCrumb() {
  return <>New bot</>;
}

export function ConnectAccountCrumb() {
  return <>Connect account</>;
}

export function CompareCrumb() {
  return <>Compare</>;
}
