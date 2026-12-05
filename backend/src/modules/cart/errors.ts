export class CartNotFoundError extends Error {
  constructor(message = "Cart not found.") {
    super(message);
    this.name = "CartNotFoundError";
  }
}

export class CartItemNotFoundError extends Error {
  constructor() {
    super("Cart item not found.");
    this.name = "CartItemNotFoundError";
  }
}

export class CartValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CartValidationError";
  }
}

export class InvalidProductionPriorityError extends CartValidationError {
  constructor() {
    super("The selected production priority is unavailable.");
    this.name = "InvalidProductionPriorityError";
  }
}

export class CartConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CartConflictError";
  }
}

export class CartCheckoutStartedError extends CartConflictError {
  constructor() {
    super("Items cannot be added to a cart that has started checkout.");
    this.name = "CartCheckoutStartedError";
  }
}

export class CartIdempotencyConflictError extends CartConflictError {
  constructor() {
    super("This idempotency key was already used for a different cart item.");
    this.name = "CartIdempotencyConflictError";
  }
}
