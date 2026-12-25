package demo;

import java.util.ArrayList;
import java.util.List;
import java.util.function.Function;

/** Fixture for the integration tests: a lambda, a generic class and an inner class. */
public class Main {

    /** A generic, static nested class. */
    public static final class Box<T extends Comparable<T>> {
        private final T value;

        public Box(T value) {
            this.value = value;
        }

        public T get() {
            return value;
        }

        public <R extends Comparable<R>> Box<R> map(Function<T, R> f) {
            return new Box<>(f.apply(value));
        }
    }

    /** An inner class that uses its outer instance. */
    public class Counter {
        private int count;

        public int increment() {
            count += step;
            return count;
        }
    }

    private final int step = 2;

    public static List<String> shout(List<String> words) {
        List<String> out = new ArrayList<>();
        words.forEach(w -> out.add(w.toUpperCase() + "!"));
        return out;
    }

    public static void main(String[] args) {
        Box<Integer> box = new Box<>(41).map(x -> x + 1);
        Counter counter = new Main().new Counter();
        counter.increment();
        System.out.println(shout(List.of("hello", "world")) + " " + box.get() + " " + counter.increment());
    }
}