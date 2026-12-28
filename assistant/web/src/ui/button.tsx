import type * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../lib/utils.js";

const buttonVariants = cva(
  "inline-flex min-h-8 max-w-full min-w-0 items-center justify-center gap-1.5 whitespace-normal break-words rounded-lg border border-transparent px-2.5 py-1 text-center font-medium text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default:
          "border-(--accent-fill-border) bg-primary bg-(image:--enamel) text-primary-foreground shadow-(--enamel-shadow) disabled:shadow-none hover:bg-(image:--enamel-hover)",
        destructive:
          "bg-(--control) text-(--risk) shadow-(--control-shadow) hover:bg-(--risk-soft)",
        outline:
          "bg-(--control) text-foreground shadow-(--control-shadow) hover:bg-(--control-hover)",
        secondary:
          "bg-(--control) text-foreground shadow-(--control-shadow) hover:bg-(--control-hover)",
        ghost:
          "text-(--fg-2) hover:bg-(--raised) hover:text-foreground aria-pressed:text-foreground",
        link: "text-foreground underline-offset-4 hover:underline",
      },
      size: {
        default: "min-h-8",
        sm: "min-h-7 rounded-md px-2.5 text-xs",
        lg: "min-h-9 px-2.5",
        icon: "size-7 min-h-7 p-0",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

export interface ButtonProps
  extends React.ComponentProps<"button">,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: ButtonProps) {
  const Comp = asChild ? Slot : "button";
  return (
    <Comp
      data-slot="button"
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}

export { Button, buttonVariants };
