package sample;

import java.util.List;
import static java.lang.Math.abs;
import java.io.*;

/** A sample class. */
public class Sample extends Base implements Shape {
  /** Computes. */
  public int compute(int x) {
    return helper(x) + this.other();
  }

  Sample() {
    new Thing();
  }

  enum Mode { A, B }

  static class Inner {
    void run() {}
  }
}

interface Shape {
  double area();
}

record Pair(int a, int b) {}
