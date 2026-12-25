import { CircleCheckIcon, InfoIcon, Loader2Icon, OctagonXIcon, TriangleAlertIcon } from "lucide-react";
import { Toaster as Sonner, type ToasterProps } from "sonner";
import { useUiStore } from "@/stores/ui";

const Toaster = (props: ToasterProps) => {
  const theme = useUiStore((s) => s.theme);
  return (
    <Sonner
      theme={theme}
      position="bottom-right"
      className="toaster group"
      icons={{
        success: <CircleCheckIcon className="size-4 text-gain" />,
        info: <InfoIcon className="size-4 text-info" />,
        warning: <TriangleAlertIcon className="size-4 text-warn" />,
        error: <OctagonXIcon className="size-4 text-loss-text" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      style={
        {
          "--normal-bg": "var(--tip)",
          "--normal-text": "var(--foreground)",
          "--normal-border": "var(--line-strong)",
          "--border-radius": "10px",
        } as React.CSSProperties
      }
      toastOptions={{ classNames: { toast: "cn-toast text-[13px]" } }}
      {...props}
    />
  );
};

export { Toaster };
