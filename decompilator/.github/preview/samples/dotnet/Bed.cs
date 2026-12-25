namespace GardenPlanner;

public enum Sunlight { Shade, Partial, Full }

public record Plant(string Name, int SpacingCm, Sunlight Needs);

/// <summary>A garden bed that knows what still fits in it.</summary>
public class Bed
{
    private readonly List<Plant> plants = new();
    private readonly double area;
    private readonly Sunlight sunlight;

    public Bed(double lengthM, double widthM, Sunlight sunlight)
    {
        area = lengthM * widthM;
        this.sunlight = sunlight;
    }

    public double Used => plants.Sum(p => Math.Pow(p.SpacingCm / 100.0, 2));

    public bool Fits(Plant plant)
    {
        return plant.Needs <= sunlight && Used + Math.Pow(plant.SpacingCm / 100.0, 2) <= area;
    }

    public void Add(Plant plant)
    {
        if (!Fits(plant))
        {
            throw new InvalidOperationException($"No room for {plant.Name} in this bed.");
        }
        plants.Add(plant);
    }
}
