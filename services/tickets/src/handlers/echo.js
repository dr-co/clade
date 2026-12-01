export function echo(ctx) {
  const { greetingPrefix, punctuation } = ctx.config;
  return { greeting: `${greetingPrefix}, ${ctx.body.name}${punctuation}` };
}
