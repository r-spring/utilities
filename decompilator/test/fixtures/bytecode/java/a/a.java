package a;

/** Names the way an obfuscator leaves them: package a, classes a and b, members a and b. */
public class a {
    private int a;
    private final b b;

    public a(b b) {
        this.b = b;
    }

    public int a(int c) {
        if (c <= 0) {
            throw new IllegalArgumentException("deposit must be positive");
        }
        this.a += c;
        return this.a;
    }

    public String b() {
        return b.a() + ": " + a;
    }

    public static void main(String[] args) {
        a x = new a(new b("decompilator"));
        x.a(42);
        System.out.println(x.b());
    }
}
