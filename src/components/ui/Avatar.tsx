import * as React from "react";
import * as AvatarPrimitive from "@radix-ui/react-avatar";
import { cn } from "../../lib/cn.js";
import { avatarColors, initialsOf } from "../../lib/utils.js";

/**
 * shadcn-style Avatar with our deterministic initials-gradient
 * fallback baked into ``AvatarFallback``.
 *
 *   <Avatar size={40}>
 *     <AvatarImage src="…" />
 *     <AvatarFallback seed="…">{initials}</AvatarFallback>
 *   </Avatar>
 *
 * Or the shortcut form, which builds the whole thing from name + seed:
 *
 *   <UserAvatar name="…" seed="…" size={40} />
 */
const Avatar = React.forwardRef<
  React.ElementRef<typeof AvatarPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Root> & { size?: number }
>(({ className, size, style, ...props }, ref) => (
  <AvatarPrimitive.Root
    ref={ref}
    className={cn(
      "relative flex shrink-0 overflow-hidden rounded-full",
      className,
    )}
    style={size ? { width: size, height: size, ...style } : style}
    {...props}
  />
));
Avatar.displayName = AvatarPrimitive.Root.displayName;

const AvatarImage = React.forwardRef<
  React.ElementRef<typeof AvatarPrimitive.Image>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Image>
>(({ className, ...props }, ref) => (
  <AvatarPrimitive.Image
    ref={ref}
    className={cn("aspect-square h-full w-full", className)}
    {...props}
  />
));
AvatarImage.displayName = AvatarPrimitive.Image.displayName;

interface AvatarFallbackProps
  extends React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Fallback> {
  /** Seed used to derive the gradient stops. Defaults to ``children``
   *  when the fallback is just text. */
  seed?: string;
}

const AvatarFallback = React.forwardRef<
  React.ElementRef<typeof AvatarPrimitive.Fallback>,
  AvatarFallbackProps
>(({ className, seed, children, style, ...props }, ref) => {
  const resolvedSeed = seed ?? (typeof children === "string" ? children : "");
  const { from, to } = avatarColors(resolvedSeed || "?");
  return (
    <AvatarPrimitive.Fallback
      ref={ref}
      className={cn(
        "flex h-full w-full items-center justify-center rounded-full font-semibold tracking-tight text-white",
        className,
      )}
      style={{
        background: `linear-gradient(135deg, ${from} 0%, ${to} 100%)`,
        ...style,
      }}
      {...props}
    >
      {children}
    </AvatarPrimitive.Fallback>
  );
});
AvatarFallback.displayName = AvatarPrimitive.Fallback.displayName;

/** Convenience wrapper — name + seed in, full avatar out. Mirrors the
 *  pre-shadcn API so existing call sites can drop in. */
export function UserAvatar({
  name,
  seed,
  size = 40,
  className,
}: {
  name: string;
  seed: string;
  size?: number;
  className?: string;
}) {
  const fontPx = Math.round(size * 0.42);
  return (
    <Avatar size={size} className={className}>
      <AvatarFallback seed={seed} style={{ fontSize: fontPx, lineHeight: 1 }}>
        {initialsOf(name)}
      </AvatarFallback>
    </Avatar>
  );
}

export { Avatar, AvatarImage, AvatarFallback };
