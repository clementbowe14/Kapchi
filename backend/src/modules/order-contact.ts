import Joi from "joi";

export const orderContactEmailSchema = Joi.string()
  .trim()
  .lowercase()
  .email({ tlds: { allow: false } });
