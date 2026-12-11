/* Fixture for the Ghidra integration test: main and one named function. */
#include <stdio.h>
#include <string.h>

int compute_checksum(const char *text)
{
    int sum = 0;
    for (size_t i = 0; i < strlen(text); i++) {
        sum = (sum * 31 + (unsigned char)text[i]) % 65521;
    }
    return sum;
}

int main(int argc, char **argv)
{
    const char *input = argc > 1 ? argv[1] : "decompilator";
    printf("checksum(%s) = %d\n", input, compute_checksum(input));
    return 0;
}