const fs = require("fs");
import { x } from "./x.mjs";

/** Greets. */
function greet(name) {
  return format(name);
}

class Greeter {
  hello() {
    return greet("w");
  }
}

const arrow = () => greet("a");

export default Greeter;
