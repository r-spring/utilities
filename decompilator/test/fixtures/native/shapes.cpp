// Fixture for the native tests: C++ classes with virtual functions, a factory and
// dynamic_cast, so the program carries vtables and run-time type information (RTTI).
#include <cstdio>

#if defined(_MSC_VER)
#define NOINLINE __declspec(noinline)
#else
#define NOINLINE __attribute__((noinline))
#endif

class Shape {
public:
    explicit Shape(const char *label) : label_(label) {}
    virtual ~Shape() {}
    virtual double area() const = 0;
    virtual const char *kind() const { return "shape"; }
    const char *label() const { return label_; }

private:
    const char *label_;
};

class Circle : public Shape {
public:
    Circle(const char *label, double radius) : Shape(label), radius_(radius) {}
    double area() const override { return 3.14159265 * radius_ * radius_; }
    const char *kind() const override { return "circle"; }

private:
    double radius_;
};

class Square : public Shape {
public:
    Square(const char *label, double side) : Shape(label), side_(side) {}
    double area() const override { return side_ * side_; }
    const char *kind() const override { return "square"; }

private:
    double side_;
};

NOINLINE Shape *make_shape(int which, double size)
{
    if (which % 2 == 0) return new Circle("round", size);
    return new Square("boxy", size);
}

NOINLINE double total_area(Shape **shapes, int count)
{
    double sum = 0;
    for (int i = 0; i < count; i++) sum += shapes[i]->area();
    return sum;
}

int main(int argc, char **argv)
{
    (void)argv;
    Shape *shapes[2];
    shapes[0] = make_shape(argc, 2.0);
    shapes[1] = make_shape(argc + 1, 3.0);
    for (int i = 0; i < 2; i++) printf("%s %s: %.2f\n", shapes[i]->kind(), shapes[i]->label(), shapes[i]->area());
    printf("total: %.2f\n", total_area(shapes, 2));
    if (Circle *c = dynamic_cast<Circle *>(shapes[0])) printf("the first one is a %s\n", c->kind());
    for (int i = 0; i < 2; i++) delete shapes[i];
    return 0;
}
