export function echo(ctx) {
  return { greeting: `Привет, ${ctx.body.name}!` };
}
