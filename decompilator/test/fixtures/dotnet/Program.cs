namespace Fixture;

public record Point(int X, int Y)
{
    public double Length => Math.Sqrt(X * X + Y * Y);
}

public static class Geometry
{
    public static IEnumerable<Point> FarFromOrigin(IEnumerable<Point> points, double min) =>
        points.Where(p => p.Length > min).OrderBy(p => p.X);

    public static async Task<int> SumLaterAsync(IEnumerable<int> values)
    {
        await Task.Delay(1);
        return values.Sum();
    }
}

public static class Program
{
    public static async Task<int> Main(string[] args)
    {
        var points = new[] { new Point(1, 2), new Point(3, 4), new Point(6, 8) };
        var far = Geometry.FarFromOrigin(points, 4).ToList();
        var total = await Geometry.SumLaterAsync(far.Select(p => p.X));
        Console.WriteLine($"{far.Count} {total}");
        return 0;
    }
}