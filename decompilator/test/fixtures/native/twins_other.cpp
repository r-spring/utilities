// The other half of twins.cpp: its lambda has the same name as the one there.
#include <cstdio>
#include <functional>

static std::function<void(int)> hook = [](int v) { std::puts("other"); std::printf("plus seven %d\n", v + 7); };

void other_hook(int value)
{
    hook(value);
}
