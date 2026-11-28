## functional
What to look for: Task cannot be finished; UI says one thing and does another ("Saved" but value reverts); wrong data shown after an action; actions that silently do nothing
Do not file: Slow pages under {{perf.slow_ms}} ms; copy or style preferences

## console
What to look for: Explain each console error and failed request in <hard_signals>: which action triggered it, and whether the customer saw any effect
Do not file: Third-party script errors on the ignore list; expected codes (401 on logout)

## usability
What to look for: Places a reasonable first-time customer would not know what to do next; missing feedback after an action; misleading labels; dead ends with no way back
Do not file: Anything in {{product.needs_design_call}}; personal taste ("I'd prefer a bigger button")

## visual
What to look for: Text cut off, overlapping elements, unreadable contrast, broken images, layout broken at 375 px width or in dark mode
Do not file: Pixel-level spacing differences; anything that only shows in one screenshot taken mid-animation
