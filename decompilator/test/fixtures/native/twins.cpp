// Fixture for the native tests, with twins_other.cpp: a lambda outside any function in each of
// two files. With /Zc:lambda (part of C++20) both are called <lambda_1> and nothing more, and so
// are the std::function templates made with them: different classes with one name, on which
// Ghidra's class recovery stops ("More than one Base Class Array").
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

static std::function<void(int)> hook = [](int v) { std::printf("twice %d\n", v * 2); };

void other_hook(int value);

int main(int argc, char **argv)
{
    (void)argv;
    Reporter *r = argc > 1 ? new LoudReporter() : new Reporter();
    r->report(argc);
    hook(argc);
    other_hook(argc);
    delete r;
    return 0;
}
