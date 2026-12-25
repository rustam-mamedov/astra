import { ApiError } from "@astra/shared";
import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2 } from "lucide-react";
import { useForm } from "react-hook-form";
import { Navigate, useLocation, useNavigate } from "react-router";
import { z } from "zod";
import { api } from "@/api";
import { Logo } from "@/components/logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useSessionStore } from "@/stores/session";

const LoginSchema = z.object({
  username: z.string().trim().min(1, "Enter your username"),
  password: z.string().min(1, "Enter your password"),
});
type LoginValues = z.infer<typeof LoginSchema>;

export function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const username = useSessionStore((s) => s.username);
  const signIn = useSessionStore((s) => s.signIn);
  const form = useForm<LoginValues>({
    resolver: zodResolver(LoginSchema),
    defaultValues: { username: "", password: "" },
  });
  const { errors, isSubmitting } = form.formState;

  if (username) return <Navigate to="/" replace />;

  const from = (location.state as { from?: string } | null)?.from ?? "/";

  const onSubmit = form.handleSubmit(async (v) => {
    try {
      const session = await api.auth.login(v.username, v.password, Intl.DateTimeFormat().resolvedOptions().timeZone);
      signIn(session.username);
      void navigate(from, { replace: true });
    } catch (err) {
      // Only a 401 means wrong credentials; rate limiting or an unreachable server say so instead.
      const message =
        err instanceof ApiError && err.code !== "UNAUTHORIZED" ? err.message : "Invalid username or password";
      form.setError("root", { message });
    }
  });

  return (
    <div className="flex min-h-dvh items-center justify-center bg-background px-4">
      <div className="w-full max-w-[360px]">
        <div className="mb-8 flex items-center gap-2.5">
          <Logo size="lg" />
        </div>
        <h1 className="text-xl font-semibold tracking-[-0.01em]">Sign in</h1>
        <p className="mt-1 text-[13px] text-muted-foreground">Launch and test trading bots on Polymarket.</p>
        <form onSubmit={onSubmit} noValidate className="mt-6 grid gap-4 rounded-xl border bg-card p-5">
          <div className="grid gap-1.5">
            <Label htmlFor="username">Username</Label>
            <Input
              id="username"
              autoComplete="username"
              autoFocus
              aria-invalid={!!errors.username}
              {...form.register("username")}
            />
            {errors.username && <p className="text-[12.5px] text-loss-text">{errors.username.message}</p>}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="password">Password</Label>
            <Input
              id="password"
              type="password"
              autoComplete="current-password"
              aria-invalid={!!errors.password}
              {...form.register("password")}
            />
            {errors.password && <p className="text-[12.5px] text-loss-text">{errors.password.message}</p>}
          </div>
          {errors.root && (
            <p
              role="alert"
              className="rounded-md border border-loss-border bg-loss-bg px-3 py-2 text-[13px] text-loss-text"
            >
              {errors.root.message}
            </p>
          )}
          <Button type="submit" size="lg" disabled={isSubmitting}>
            {isSubmitting && <Loader2 className="size-4 animate-spin" />}
            Sign in
          </Button>
        </form>
      </div>
    </div>
  );
}
