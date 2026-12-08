export const onRequest = (context, next) => {
  context.locals.trail.push("post");
  return next();
};
