// Fixture for the native tests: two inline functions with a lambda each (elsewhere the
// compiler puts a hash in a lambda's name). Both lambdas are called
// <lambda_1>, and so are the std::function templates made with them: classes that share one
// name, on which Ghidra's class recovery stops ("More than one Base Class Array").
#include <cstdio>
#include <functional>

class Reporter {
public:
    virtual ~Reporter() {}
    virtual void report(int value) { std::printf("value %d\n", value); }
};

class LoudReporter : public Reporter {
public:
    void report(int value) override { std::printf("VALUE %d!\n", value); }
};

inline __declspec(noinline) std::function<void(int)> times_two(Reporter *r)
{
    return [r](int v) { r->report(v * 2); };
}

inline __declspec(noinline) std::function<void(int)> plus_offset(Reporter *r, int offset)
{
    return [r, offset](int v) { r->report(v + offset); std::puts("offset"); };
}

int main(int argc, char **argv)
{
    (void)argv;
    Reporter *r = argc > 1 ? new LoudReporter() : new Reporter();
    times_two(r)(argc);
    plus_offset(r, 7)(argc);
    delete r;
    return 0;
}
